export const title = "追加指示と完了報告"
export const state = v => {
  if (v.published) return v.published === v.wanted ? "最新の結果を掲載" : "旧版を誤って掲載"
  if (v.draft === v.wanted) return "掲載待ち"
  if (v.draft) return v.received === v.wanted ? "要約の更新待ち" : "A の再報告待ち"
  if (v.received === v.wanted) return v.otherDone ? "両方の報告が到着" : "B の報告待ち"
  return v.otherDone ? "A の最新報告待ち" : "A と B の報告待ち"
}
export const step = (name, from, to) => ({
  Edit:"A に追加指示", FinishA:"A の作業終了", ReceiveA:"A の報告を受信",
  ReceiveB:"B の報告を受信", Prepare:from.draft ? "要約を更新" : "結果を要約",
  Publish:"元の会話に掲載", Done:"掲載済み"
})[name] ?? name
export const group = v => v.published ? "掲載" : v.draft ? (v.draft === v.wanted ? "準備" : "保留") : "集約"
export const colors = { "掲載":"teal", "準備":"blue", "保留":"orange", "集約":"purple" }
