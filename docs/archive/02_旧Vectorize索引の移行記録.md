# 旧Vectorize索引の移行記録

種類: 記録
実施日: 2026-07-31
対象: 旧OpenAI・BGE-M3用の検索索引

2026年7月30日・31日の旧検索索引の同期証跡と、当時の同期設定と費用試算を記録します。

## 目的

該当なし

## 対象と方法

### Environment sync

同期には、対象CloudflareアカウントのWorkers AI ReadとVectorize Read／Writeだけに限定したAPI tokenを使います。値はログ、引数、repositoryへ残さないでください。

```powershell
$env:CLOUDFLARE_ACCOUNT_ID = "<account-id>"
$env:CLOUDFLARE_API_TOKEN = "<scoped-token>"
$env:VECTORIZE_INDEX_NAME = "acecore-schools-search-bge-m3-1024-production-v1"
npm run sync:vectorize
```

## 経過

2026-07-30に検索用D1へmigration `0001`〜`0003`を適用し、当時のcorpusを旧BGE-M3用の
検索基盤へ収束させました。この実績は今回の新しいBGE-M3用1024次元indexへ引き継ぎません。
同日、公開routeを持たない`acecore-schools-search-maintenance`をdeployし、cron `17 * * * *`を
Cloudflare APIで確認しました。旧index `acecore-schools-search-production` は参照しませんが削除せず、今回の即時rollbackには直前のOpenAI用1536次元indexを使います。

## 結果

旧OpenAI用1536次元indexは2026-07-31のProduction run `30599692065`でmain corpus 7件へ同期したrollback資産です。BGE-M3用indexの完了判定には使いません。

## 判断

### Cost guardrails

`@cf/baai/bge-m3`は100万input tokenあたり$0.012です。1024次元のdense vectorをそのままVectorizeへ保存します。VectorizeはFreeで月3,000万
queried dimensions／500万stored dimensions、Paidで最初の5,000万／1,000万が含まれます。
保存量7件なら`7 vectors × 1,024 dimensions = 7,168 stored dimensions`です。

全体上限20検索/分が30日間続く仮定では、最大864,000 query、約1,327.1 million queried
dimensionsです。BGE-M3 embedding費用は`月間input token ÷ 1,000,000 × $0.012`で計算します。いずれも上限からの試算であり実績では
ありません。

## 残件

該当なし

## 参照

- [Vectorize検索運用](../04_運用設計/01_Vectorize検索運用.md)
