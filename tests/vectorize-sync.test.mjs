import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  SEARCH_EMBEDDING_DIMENSIONS,
  SEARCH_REQUIRED_SOURCE_PATHS,
  calculateSearchChunkDigest,
  calculateSearchCorpusVersion,
} from "../scripts/build-search-corpus.mjs";
import {
  PRODUCTION_INDEX_NAME,
  VOYAGE_INDEX_NAME,
  extractEmbeddingData,
  probeVoyageDocument,
  syncVectorize,
  validateCorpus,
} from "../scripts/sync-vectorize.mjs";

const embedding = Array.from(
  { length: SEARCH_EMBEDDING_DIMENSIONS },
  () => 0.01,
);

function vectorId(index) {
  return `schools-v2-${index.toString(16).padStart(48, "0")}`;
}

function v1VectorId(index) {
  return `schools-v1-${index.toString(16).padStart(48, "0")}`;
}

function createCorpus({ vectorCount = 6 } = {}) {
  const sourceUrls = [...SEARCH_REQUIRED_SOURCE_PATHS];
  while (sourceUrls.length < vectorCount) {
    sourceUrls.push(`/extra-${sourceUrls.length + 1}/`);
  }
  const chunks = Array.from({ length: vectorCount }, (_, index) => {
    const url = sourceUrls[index % sourceUrls.length];
    const chunk = {
      id: vectorId(index + 1),
      namespace: "ja",
      text: `Schools検索用の公開本文 ${index + 1}`,
      metadata: {
        url,
        title: `公開ページ ${index + 1}`,
        section: `セクション ${index + 1}`,
        excerpt: `公開情報の短い抜粋 ${index + 1}`,
        contentType: url === "/" ? "home" : "page",
        locale: "ja",
      },
    };
    chunk.metadata.contentDigest = calculateSearchChunkDigest(chunk);
    return chunk;
  });
  const version = calculateSearchCorpusVersion(chunks);
  return {
    schemaVersion: 1,
    version,
    embedding: {
      model: "@cf/baai/bge-m3",
      dimensions: SEARCH_EMBEDDING_DIMENSIONS,
      metric: "cosine",
    },
    chunking: {
      targetCharacters: 850,
      maximumCharacters: 1200,
      overlapCharacters: 120,
    },
    sourceCount: sourceUrls.length,
    sourceUrls,
    vectorCount: chunks.length,
    localeCounts: { ja: chunks.length },
    chunks,
  };
}

async function writeCorpusFile(corpus) {
  const directory = await mkdtemp(join(tmpdir(), "schools-vectorize-sync-"));
  const corpusFile = join(directory, "corpus.json");
  await writeFile(corpusFile, JSON.stringify(corpus), "utf8");
  return { corpusFile, directory };
}

function cloudflareResponse(result, status = 200) {
  return Response.json(
    status >= 400
      ? {
          success: false,
          errors: [{ message: String(result) }],
        }
      : { success: true, result },
    { status },
  );
}

function createSyncFetch(
  initialIds,
  expectedIds,
  {
    dimensions = 1024,
    indexName = PRODUCTION_INDEX_NAME,
    existingChunks = [],
    deleteVisibilityDelayLists = 0,
    upsertVisibilityDelayReads = 0,
    convergenceUnmanagedId = null,
  } = {},
) {
  const currentIds = new Set(initialIds);
  const currentVectors = new Map(
    existingChunks.map((chunk) => [
      chunk.id,
      {
        id: chunk.id,
        namespace: chunk.namespace,
        metadata: structuredClone(chunk.metadata),
      },
    ]),
  );
  const calls = [];
  let lastMutationId = "";
  let staleDeleteIds = null;
  let remainingStaleDeleteLists = 0;
  let staleUpsertVectors = null;
  let remainingStaleUpsertReads = 0;

  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const parsedUrl = new URL(url);

    if (
      parsedUrl.pathname.endsWith(`/vectorize/v2/indexes/${indexName}`) &&
      (init.method || "GET") === "GET"
    ) {
      return cloudflareResponse({
        config: { dimensions, metric: "cosine" },
      });
    }

    if (
      parsedUrl.pathname.endsWith(`/vectorize/v2/indexes/${indexName}/list`)
    ) {
      assert.equal(parsedUrl.searchParams.has("namespace"), false);
      let visibleIds = currentIds;
      if (lastMutationId && convergenceUnmanagedId) {
        visibleIds = new Set([...currentIds, convergenceUnmanagedId]);
      } else if (remainingStaleDeleteLists > 0 && staleDeleteIds) {
        visibleIds = staleDeleteIds;
        remainingStaleDeleteLists -= 1;
      }
      return cloudflareResponse({
        vectors: [...visibleIds].map((id) => ({ id })),
        isTruncated: false,
      });
    }

    if (
      parsedUrl.pathname.endsWith(
        `/vectorize/v2/indexes/${indexName}/get_by_ids`,
      )
    ) {
      const ids = JSON.parse(init.body).ids;
      let visibleVectors = currentVectors;
      if (remainingStaleUpsertReads > 0 && staleUpsertVectors) {
        visibleVectors = staleUpsertVectors;
        remainingStaleUpsertReads -= 1;
      }
      return cloudflareResponse(
        ids
          .filter((id) => currentIds.has(id))
          .map(
            (id) =>
              visibleVectors.get(id) || {
                id,
                namespace: "ja",
                metadata: {},
              },
          ),
      );
    }

    if (parsedUrl.pathname.endsWith("/ai/run/@cf/baai/bge-m3")) {
      const input = JSON.parse(init.body);
      assert.equal(init.headers.get("Authorization"), "Bearer token");
      assert.equal(input.truncate_inputs, false);
      return cloudflareResponse({
        data: input.text.map(() => embedding),
        shape: [input.text.length, 1024],
        pooling: "cls",
      });
    }

    if (
      parsedUrl.pathname.endsWith(`/vectorize/v2/indexes/${indexName}/upsert`)
    ) {
      staleUpsertVectors = new Map(currentVectors);
      remainingStaleUpsertReads = upsertVisibilityDelayReads;
      const ndjson = await init.body.get("vectors").text();
      for (const line of ndjson.trim().split("\n")) {
        const vector = JSON.parse(line);
        currentIds.add(vector.id);
        currentVectors.set(vector.id, vector);
      }
      lastMutationId = "upsert-mutation";
      return cloudflareResponse({ mutationId: lastMutationId });
    }

    if (
      parsedUrl.pathname.endsWith(
        `/vectorize/v2/indexes/${indexName}/delete_by_ids`,
      )
    ) {
      staleDeleteIds = new Set(currentIds);
      remainingStaleDeleteLists = deleteVisibilityDelayLists;
      for (const id of JSON.parse(init.body).ids) {
        currentIds.delete(id);
        currentVectors.delete(id);
      }
      lastMutationId = "delete-mutation";
      return cloudflareResponse({ mutationId: lastMutationId });
    }

    if (
      parsedUrl.pathname.endsWith(`/vectorize/v2/indexes/${indexName}/info`)
    ) {
      return cloudflareResponse({ processedUpToMutation: lastMutationId });
    }

    throw new Error(`Unexpected Cloudflare request: ${url}`);
  };

  return {
    calls,
    fetchImpl,
    currentIds,
    assertConverged() {
      assert.deepEqual(currentIds, new Set(expectedIds));
    },
  };
}

test("Schools用のja corpusを検証する", () => {
  assert.doesNotThrow(() => validateCorpus(createCorpus()));
});

test("source/vector最低件数と必須routeを検証する", () => {
  const tooFewVectors = createCorpus();
  tooFewVectors.vectorCount = 5;
  tooFewVectors.chunks = tooFewVectors.chunks.slice(0, 5);
  tooFewVectors.localeCounts.ja = 5;
  assert.throws(() => validateCorpus(tooFewVectors), /between 6 and 500/u);

  const missingRoute = createCorpus();
  missingRoute.sourceUrls = missingRoute.sourceUrls.filter(
    (url) => url !== "/faq/",
  );
  missingRoute.sourceUrls.push("/other/");
  assert.throws(() => validateCorpus(missingRoute), /missing required/u);
});

test("ja以外、重複ID、改変versionを拒否する", () => {
  const wrongNamespace = createCorpus();
  wrongNamespace.chunks[0].namespace = "en";
  assert.throws(() => validateCorpus(wrongNamespace), /invalid chunk/u);

  const duplicateId = createCorpus();
  duplicateId.chunks[1].id = duplicateId.chunks[0].id;
  assert.throws(() => validateCorpus(duplicateId), /Duplicate vector id/u);

  const wrongVersion = createCorpus();
  wrongVersion.version = "0".repeat(20);
  assert.throws(() => validateCorpus(wrongVersion), /version/u);
});

test("Workers AI embeddingの件数・1024次元・有限値を検証する", () => {
  assert.deepEqual(
    extractEmbeddingData(
      { data: [embedding], shape: [1, 1024], pooling: "cls" },
      1,
    ),
    [embedding],
  );
  assert.throws(
    () => extractEmbeddingData({ data: [[0.1]] }, 1),
    /1024 finite values/u,
  );
  assert.throws(
    () =>
      extractEmbeddingData(
        { data: [embedding, embedding], shape: [1, 1024] },
        2,
      ),
    /invalid embedding shape/u,
  );
  assert.throws(
    () => extractEmbeddingData({ data: [] }, 1),
    /returned 0 embeddings/u,
  );
});

test("Voyageの文書ベクトルは専用索引にだけ同期され、応答順序に依存しない", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const mock = createSyncFetch(
    [],
    corpus.chunks.map(({ id }) => id),
    { indexName: VOYAGE_INDEX_NAME },
  );
  const options = {
    accountId: "test-account",
    apiToken: "synthetic-cloudflare-token",
    indexName: VOYAGE_INDEX_NAME,
    corpusFile,
    confirmProductionVersion: corpus.version,
    logger: { log() {} },
  };

  await assert.rejects(
    syncVectorize({
      ...options,
      voyageApiKey: "",
      fetchImpl: () => assert.fail("missing key must stop before requests"),
    }),
    /VOYAGE_API_KEY/u,
  );

  const result = await syncVectorize({
    ...options,
    voyageApiKey: "synthetic-voyage-key",
    fetchImpl: async (url, init) => {
      if (new URL(url).host === "api.cloudflare.com") {
        assert.ok(String(url).includes(VOYAGE_INDEX_NAME));
        assert.equal(
          new Headers(init.headers).get("Authorization"),
          "Bearer synthetic-cloudflare-token",
        );
        return mock.fetchImpl(url, init);
      }
      assert.equal(url, "https://ai.mongodb.com/v1/embeddings");
      assert.equal(init.headers.Authorization, "Bearer synthetic-voyage-key");
      assert.equal(init.redirect, "error");
      assert.deepEqual(JSON.parse(init.body), {
        input: corpus.chunks.map(({ text }) => text),
        model: "voyage-4-lite",
        input_type: "document",
        output_dimension: 1024,
        output_dtype: "float",
        truncation: false,
      });
      return Response.json({
        model: "voyage-4-lite",
        data: corpus.chunks
          .map((_, index) => ({
            index,
            embedding: [index + 1, ...embedding.slice(1)],
          }))
          .reverse(),
      });
    },
    mutationPollIntervalMs: 0,
  });

  assert.equal(result.upserted, corpus.vectorCount);
  const { init } = mock.calls.find(({ url }) => url.endsWith("/upsert"));
  const vectors = (await init.body.get("vectors").text())
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    vectors.map(({ id, values }) => [id, values[0]]),
    corpus.chunks.map(({ id }, index) => [id, index + 1]),
  );
});

test("dry-runは認証なしでcorpusとindex allowlistを検証する", async (t) => {
  const { corpusFile, directory } = await writeCorpusFile(createCorpus());
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logs = [];

  const result = await syncVectorize({
    corpusFile,
    dryRun: true,
    indexName: PRODUCTION_INDEX_NAME,
    logger: { log: (value) => logs.push(value) },
  });
  assert.equal(result.dryRun, true);
  assert.equal(result.sources, 6);
  assert.equal(result.vectors, 6);
  assert.equal(logs.length, 1);

  await assert.rejects(
    syncVectorize({
      corpusFile,
      dryRun: true,
      indexName: "other-project-index",
    }),
    /must be one of/u,
  );
});

test("存在しないindexを同期処理から暗黙作成しない", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];

  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "token",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      confirmProductionVersion: corpus.version,
      fetchImpl: async (url, init = {}) => {
        calls.push({ url, init });
        return cloudflareResponse("not found", 404);
      },
      logger: { log: () => {} },
    }),
    /does not exist/u,
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, undefined);
});

test("production同期には明示確認が必要", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  t.after(() => rm(directory, { recursive: true, force: true }));

  for (const confirmProductionVersion of [undefined, "0".repeat(20)]) {
    await assert.rejects(
      syncVectorize({
        accountId: "account",
        apiToken: "token",
        indexName: PRODUCTION_INDEX_NAME,
        corpusFile,
        confirmProductionVersion,
        fetchImpl: async () => {
          throw new Error("must not fetch");
        },
      }),
      /Production sync requires/u,
    );
  }

  let requests = 0;
  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "token",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      confirmProductionVersion: corpus.version,
      fetchImpl: async () => {
        requests += 1;
        return cloudflareResponse("not found", 404);
      },
      logger: { log: () => {} },
    }),
    /does not exist/u,
  );
  assert.equal(requests, 1);
});

test("変更と追加だけをembeddingし、古いIDを削除して再実行でも再課金しない", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const expectedIds = corpus.chunks.map(({ id }) => id);
  const staleId = vectorId(99);
  const mock = createSyncFetch(
    [...expectedIds.slice(0, -1), staleId],
    expectedIds,
    {
      existingChunks: [
        {
          ...corpus.chunks[0],
          metadata: { ...corpus.chunks[0].metadata, title: "古いタイトル" },
        },
        ...corpus.chunks.slice(1, -1),
      ],
    },
  );

  const options = {
    accountId: "account",
    apiToken: "token",
    indexName: PRODUCTION_INDEX_NAME,
    corpusFile,
    confirmProductionVersion: corpus.version,
    fetchImpl: mock.fetchImpl,
    sleepImpl: async () => {},
    mutationPollIntervalMs: 0,
    logger: { log: () => {} },
  };
  const result = await syncVectorize(options);

  assert.equal(result.upserted, 2);
  assert.equal(result.deleted, 1);
  assert.equal(result.mutationId, "delete-mutation");
  mock.assertConverged();
  assert.ok(mock.calls.some(({ url }) => url.endsWith("/upsert")));
  assert.ok(mock.calls.some(({ url }) => url.endsWith("/delete_by_ids")));
  assert.ok(mock.calls.some(({ url }) => url.endsWith("/info")));
  const embeddingRequests = mock.calls.filter(({ url }) =>
    url.endsWith("/ai/run/@cf/baai/bge-m3"),
  );
  assert.deepEqual(
    embeddingRequests.map(({ init }) => JSON.parse(init.body).text),
    [[corpus.chunks[0].text, corpus.chunks.at(-1).text]],
  );
  mock.calls.length = 0;
  assert.equal((await syncVectorize(options)).noop, true);
  assert.equal(
    mock.calls.some(
      ({ url }) =>
        url.includes("/ai/run/") ||
        url.endsWith("/upsert") ||
        url.endsWith("/delete_by_ids"),
    ),
    false,
  );
});

test("本文digestが一致するcorpusはmutationせず成功receiptを残す", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  const receiptFile = join(directory, "receipt.json");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const expectedIds = corpus.chunks.map(({ id }) => id);
  const mock = createSyncFetch(expectedIds, expectedIds, {
    existingChunks: corpus.chunks,
  });

  const result = await syncVectorize({
    accountId: "account",
    apiToken: "token",
    indexName: PRODUCTION_INDEX_NAME,
    corpusFile,
    confirmProductionVersion: corpus.version,
    receiptFile,
    fetchImpl: mock.fetchImpl,
    logger: { log: () => {} },
  });

  assert.equal(result.noop, true);
  assert.equal(result.upserted, 0);
  assert.equal(result.mutationId, null);
  assert.equal(
    mock.calls.some(({ url }) => url.endsWith("/ai/run/@cf/baai/bge-m3")),
    false,
  );
  assert.equal(
    mock.calls.some(({ url }) => url.endsWith("/upsert")),
    false,
  );

  const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
  assert.equal(receipt.status, "success");
  assert.equal(receipt.target.corpusVersion, corpus.version);
  assert.equal(receipt.result.noop, true);
  assert.match(receipt.completedAt, /^\d{4}-\d{2}-\d{2}T/u);
});

test("失敗時もtokenを含まないfailure receiptを残す", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  const receiptFile = join(directory, "receipt.json");
  t.after(() => rm(directory, { recursive: true, force: true }));

  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "secret-token-value",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      receiptFile,
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    }),
    /Production sync requires/u,
  );

  const receiptText = await readFile(receiptFile, "utf8");
  const receipt = JSON.parse(receiptText);
  assert.equal(receipt.status, "failure");
  assert.match(receipt.error.message, /Production sync requires/u);
  assert.equal(receiptText.includes("secret-token-value"), false);
});

test("20%超削除はv1からv2への限定migrationだけ許可する", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const expectedIds = corpus.chunks.map(({ id }) => id);
  const v1Ids = expectedIds.map((_, index) => v1VectorId(index + 1));

  const blocked = createSyncFetch(v1Ids, expectedIds);
  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "token",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      confirmProductionVersion: corpus.version,
      fetchImpl: blocked.fetchImpl,
      logger: { log: () => {} },
    }),
    /only the reviewed --migrate-v1-to-v2 path/u,
  );

  const migration = createSyncFetch(v1Ids, expectedIds);
  const result = await syncVectorize({
    accountId: "account",
    apiToken: "token",
    indexName: PRODUCTION_INDEX_NAME,
    corpusFile,
    confirmProductionVersion: corpus.version,
    allowV1ToV2Migration: true,
    fetchImpl: migration.fetchImpl,
    sleepImpl: async () => {},
    mutationPollIntervalMs: 0,
    logger: { log: () => {} },
  });
  assert.equal(result.deleted, v1Ids.length);
  migration.assertConverged();

  const unsafeV2Delete = createSyncFetch(
    [...expectedIds, vectorId(98), vectorId(99)],
    expectedIds,
  );
  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "token",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      confirmProductionVersion: corpus.version,
      allowV1ToV2Migration: true,
      fetchImpl: unsafeV2Delete.fetchImpl,
      logger: { log: () => {} },
    }),
    /only the reviewed --migrate-v1-to-v2 path/u,
  );
});

test("delete反映が遅れてもfresh listを再取得して収束する", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const expectedIds = corpus.chunks.map(({ id }) => id);
  const v1Ids = expectedIds.map((_, index) => v1VectorId(index + 1));
  const mock = createSyncFetch(v1Ids, expectedIds, {
    deleteVisibilityDelayLists: 2,
  });
  const logs = [];

  const result = await syncVectorize({
    accountId: "account",
    apiToken: "token",
    indexName: PRODUCTION_INDEX_NAME,
    corpusFile,
    confirmProductionVersion: corpus.version,
    allowV1ToV2Migration: true,
    fetchImpl: mock.fetchImpl,
    sleepImpl: async () => {},
    mutationPollIntervalMs: 0,
    convergencePollIntervalMs: 0,
    logger: { log: (value) => logs.push(JSON.parse(value)) },
  });

  assert.equal(result.deleted, v1Ids.length);
  mock.assertConverged();
  assert.equal(
    logs.filter(({ event }) => event === "vectorize_convergence_wait").length,
    2,
  );
  assert.equal(
    logs.find(({ event }) => event === "vectorize_convergence_confirmed")
      ?.attempt,
    3,
  );
  assert.equal(
    mock.calls.filter(({ url }) => url.endsWith("/delete_by_ids")).length,
    1,
  );
  const upsertCall = mock.calls.findIndex(({ url }) => url.endsWith("/upsert"));
  const deleteCall = mock.calls.findIndex(({ url }) =>
    url.endsWith("/delete_by_ids"),
  );
  const firstInfoCall = mock.calls.findIndex(({ url }) =>
    url.endsWith("/info"),
  );
  assert.ok(upsertCall < firstInfoCall && firstInfoCall < deleteCall);
});

test("v1とv2が混在する再dispatchをmigration時だけ収束させる", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  const receiptFile = join(directory, "receipt.json");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const expectedIds = corpus.chunks.map(({ id }) => id);
  const v1Ids = expectedIds.map((_, index) => v1VectorId(index + 1));
  const mixedIds = [...v1Ids, ...expectedIds.slice(0, 3)];

  const blocked = createSyncFetch(mixedIds, expectedIds, {
    existingChunks: corpus.chunks.slice(0, 3),
  });
  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "token",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      confirmProductionVersion: corpus.version,
      fetchImpl: blocked.fetchImpl,
      logger: { log: () => {} },
    }),
    /only the reviewed --migrate-v1-to-v2 path/u,
  );
  assert.equal(
    blocked.calls.filter(
      ({ url }) => url.endsWith("/upsert") || url.endsWith("/delete_by_ids"),
    ).length,
    0,
  );

  const migration = createSyncFetch(mixedIds, expectedIds, {
    existingChunks: corpus.chunks.slice(0, 3),
  });
  const result = await syncVectorize({
    accountId: "account",
    apiToken: "token",
    indexName: PRODUCTION_INDEX_NAME,
    corpusFile,
    confirmProductionVersion: corpus.version,
    receiptFile,
    allowV1ToV2Migration: true,
    fetchImpl: migration.fetchImpl,
    sleepImpl: async () => {},
    mutationPollIntervalMs: 0,
    convergencePollIntervalMs: 0,
    logger: { log: () => {} },
  });

  assert.equal(result.deleted, v1Ids.length);
  assert.equal(
    migration.calls.filter(({ url }) => url.endsWith("/upsert")).length,
    1,
  );
  assert.equal(
    migration.calls.filter(({ url }) => url.endsWith("/delete_by_ids")).length,
    1,
  );
  migration.assertConverged();
  const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
  assert.equal(receipt.status, "success");
  assert.equal(receipt.result.deleted, v1Ids.length);
});

test("ID一致後もmetadata反映をfresh readで確認する", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const expectedIds = corpus.chunks.map(({ id }) => id);
  const staleChunks = corpus.chunks.map((chunk) => ({
    ...chunk,
    metadata: {
      ...chunk.metadata,
      contentDigest: "0".repeat(64),
    },
  }));
  const mock = createSyncFetch(expectedIds, expectedIds, {
    existingChunks: staleChunks,
    upsertVisibilityDelayReads: 2,
  });
  const logs = [];

  const result = await syncVectorize({
    accountId: "account",
    apiToken: "token",
    indexName: PRODUCTION_INDEX_NAME,
    corpusFile,
    confirmProductionVersion: corpus.version,
    fetchImpl: mock.fetchImpl,
    sleepImpl: async () => {},
    mutationPollIntervalMs: 0,
    convergencePollIntervalMs: 0,
    logger: { log: (value) => logs.push(JSON.parse(value)) },
  });

  assert.equal(result.deleted, 0);
  assert.equal(result.upserted, expectedIds.length);
  assert.deepEqual(
    logs
      .filter(({ event }) => event === "vectorize_convergence_wait")
      .map(({ contentMismatch }) => contentMismatch),
    [true, true],
  );
  assert.equal(
    logs.find(({ event }) => event === "vectorize_convergence_confirmed")
      ?.attempt,
    3,
  );
});

test("収束timeout時はmutationを再送せずfailure receiptを残す", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  const receiptFile = join(directory, "receipt.json");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const expectedIds = corpus.chunks.map(({ id }) => id);
  const v1Ids = expectedIds.map((_, index) => v1VectorId(index + 1));
  const mock = createSyncFetch(v1Ids, expectedIds, {
    deleteVisibilityDelayLists: Number.POSITIVE_INFINITY,
  });

  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "token",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      confirmProductionVersion: corpus.version,
      receiptFile,
      allowV1ToV2Migration: true,
      fetchImpl: mock.fetchImpl,
      sleepImpl: async () => {},
      mutationPollIntervalMs: 0,
      convergencePollIntervalMs: 0,
      convergenceWaitTimeoutMs: 0,
      logger: { log: () => {} },
    }),
    /did not converge: 0 missing and 6 unexpected/u,
  );

  assert.equal(
    mock.calls.filter(({ url }) => url.endsWith("/upsert")).length,
    1,
  );
  assert.equal(
    mock.calls.filter(({ url }) => url.endsWith("/delete_by_ids")).length,
    1,
  );
  const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
  assert.equal(receipt.status, "failure");
  assert.match(receipt.error.message, /did not converge/u);
});

test("収束待機中の管理外IDは即停止してmutationを再送しない", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const expectedIds = corpus.chunks.map(({ id }) => id);
  const v1Ids = expectedIds.map((_, index) => v1VectorId(index + 1));
  const mock = createSyncFetch(v1Ids, expectedIds, {
    convergenceUnmanagedId: "another-project-vector",
  });

  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "token",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      confirmProductionVersion: corpus.version,
      allowV1ToV2Migration: true,
      fetchImpl: mock.fetchImpl,
      sleepImpl: async () => {},
      mutationPollIntervalMs: 0,
      convergencePollIntervalMs: 0,
      logger: { log: () => {} },
    }),
    /contains 1 unmanaged vector id/u,
  );

  assert.equal(
    mock.calls.filter(({ url }) => url.endsWith("/upsert")).length,
    1,
  );
  assert.equal(
    mock.calls.filter(({ url }) => url.endsWith("/delete_by_ids")).length,
    1,
  );
});

test("管理外ID、20%超削除、index設定不一致では変更前に停止する", async (t) => {
  const corpus = createCorpus();
  const { corpusFile, directory } = await writeCorpusFile(corpus);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const expectedIds = corpus.chunks.map(({ id }) => id);

  const unmanaged = createSyncFetch(
    [...expectedIds, "another-project-vector"],
    expectedIds,
  );
  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "token",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      confirmProductionVersion: corpus.version,
      fetchImpl: unmanaged.fetchImpl,
      logger: { log: () => {} },
    }),
    /unmanaged vector id/u,
  );

  const largeDelete = createSyncFetch(
    [...expectedIds, vectorId(98), vectorId(99)],
    expectedIds,
  );
  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "token",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      confirmProductionVersion: corpus.version,
      fetchImpl: largeDelete.fetchImpl,
      logger: { log: () => {} },
    }),
    /Refusing to delete 2\/8 vectors/u,
  );

  const wrongDimensions = createSyncFetch(expectedIds, expectedIds, {
    dimensions: 768,
  });
  await assert.rejects(
    syncVectorize({
      accountId: "account",
      apiToken: "token",
      indexName: PRODUCTION_INDEX_NAME,
      corpusFile,
      confirmProductionVersion: corpus.version,
      fetchImpl: wrongDimensions.fetchImpl,
      logger: { log: () => {} },
    }),
    /must use 1024 dimensions/u,
  );
});

test("合成文書の検証は本番同期と同じVoyage契約で1件だけ要求する", async () => {
  let calls = 0;
  const result = await probeVoyageDocument({
    voyageApiKey: "synthetic-key",
    async fetchImpl(url, options) {
      calls += 1;
      assert.equal(url, "https://ai.mongodb.com/v1/embeddings");
      assert.equal(options.headers.Authorization, "Bearer synthetic-key");
      const body = JSON.parse(options.body);
      assert.equal(body.model, "voyage-4-lite");
      assert.equal(body.input_type, "document");
      assert.equal(body.input.length, 1);
      assert.equal(body.output_dimension, 1024);
      assert.equal(body.output_dtype, "float");
      assert.equal(body.truncation, false);
      return Response.json({
        model: "voyage-4-lite",
        data: [{ index: 0, embedding }],
      });
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { model: "voyage-4-lite", dimensions: 1024 });
  await assert.rejects(
    probeVoyageDocument({
      voyageApiKey: "",
      fetchImpl() {
        assert.fail("unexpected fetch");
      },
    }),
    /VOYAGE_API_KEY/,
  );
  await assert.rejects(
    probeVoyageDocument({
      voyageApiKey: "synthetic-key",
      fetchImpl: async () =>
        Response.json({ model: "wrong", data: [{ index: 0, embedding }] }),
    }),
    /invalid embedding response/,
  );
});
