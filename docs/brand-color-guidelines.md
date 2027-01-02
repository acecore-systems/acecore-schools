# Schoolsのブランドカラー

種類: ガイドライン・標準
状態: 有効
確認日: 未確認

Acecore Schoolsで承認されたブランドカラー、ロゴ、faviconの適用条件と検証項目をまとめます。

## 適用範囲

Acecore のロゴは [ui-base の原版](https://github.com/acecore-systems/ui-base/tree/main/brand/108g) から同期する。横組み・縦組み・文字・シンボルの寸法と配色は[ロゴの設計](https://acecore.net/brand/)で確認できる。 [共通ガイド](https://github.com/acecore-systems/acecore-net/blob/main/docs/03_詳細設計/07_ブランドカラーと球状グラデーション.md) に従い、2026-10-24 に採用した事業色と背景の組み合わせを引き継ぐ。

## 決まり

- 明背景は上/左の弧と右上矢印の2pathがtheme radial、下/右の弧と左下矢印の2pathが白基調（#ffffff 0%→#f0f3ff 55%→#e1e7f0 100%）。中央は明背景でロゴ専用の青 #0000e6。強い光沢を加えず、path/clip・比率・余白を保持する。
- 色背景では中央を含め全体を白無地とする。最新の「濃い背景の時は真ん中無地」の指定が旧「中央常時blue」を上書き。faviconも同じ中央色を保持し、文書imgは実背景で明示選択する。
- 白いヘッダーとフッターには /brand/acecore-horizontal.svg を使う。シンボル単体は実背景で /logo.svg と /logo-on-dark.svg を選び、/favicon.svg はブラウザの外観に合わせて切り替える。
- CSSは--logo-paint・--logo-pale-paint・--logo-on-theme・--logo-center・--logo-center-on-theme・--logo-theme-backgroundへ同期。旧--sphere-paintと白い光沢の重ねを廃止。座標と停止点は共通正本を参照する。
- 社名だけの表示には /brand/acecore-wordmark.svg を使う。A の横棒と中央の c は #0000e6。各事業名は頭文字だけ事業色、残りと本文は #20252b。操作部品の共通青は #0656d9 を維持する。
- 元写真・Hatt・作品・図・価格・本文・翻訳・既存機能は不変。承認されたロゴSVGとコード生成ブランドOGだけを同期し、写真OGを差し替えない。

desktop/mobile、OS外観、小さいfavicon、既存header/footer、OGと形状保全を確認する。build・format・diff checkと必要な既存検証を行い、CI・Preview・本番を区別する。過去のgroup-ui-standard.mdと旧承認HTMLは履歴として参照し、最新の本ガイドを優先する。

社名画像の代替テキストと事業名で正しく読み上げられるようにする。本文中の社名は一続きの文字列として記す。Designs の D は inline-block と十分な行高で描き、CTA とフッターの境界帯はフッター側の1本とする。ピンチ操作での拡大を維持する。

ロゴimgの円形border-radiusやclip/maskで矢印先端を隠さない。Systems/Schools footerの旧50% radiusと4px paddingは除去し、元SVGのviewBox/path/clipは維持。中央丸は明背景で公式青、濃い背景では白単色。

## 例外

該当なし

## 参照

- [ブランド更新とmain統合の記録](archive/01_ブランド更新とmain統合の記録.md)
