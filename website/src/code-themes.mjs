/** Few colours, so that code looks the same in every sample and stays quiet next to text. */
const theme = (name, type, { ink, muted, keyword, string, call, constant, type: typeName }) => ({
  name,
  type,
  colors: { "editor.background": type === "dark" ? "#0a0a0a" : "#ffffff", "editor.foreground": ink },
  settings: [
    { settings: { foreground: ink } },
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: muted } },
    { scope: ["keyword", "storage", "keyword.operator.new"], settings: { foreground: keyword } },
    { scope: ["keyword.operator", "punctuation", "storage.type.function.arrow"], settings: { foreground: ink } },
    { scope: ["string", "punctuation.definition.string", "markup.inserted"], settings: { foreground: string } },
    { scope: ["entity.name.function", "support.function"], settings: { foreground: call } },
    { scope: ["constant", "variable.language", "support.constant"], settings: { foreground: constant } },
    {
      scope: ["entity.name.type", "support.type.primitive", "support.class", "entity.name.tag"],
      settings: { foreground: typeName },
    },
    { scope: ["support.type.property-name.json", "entity.other.attribute-name"], settings: { foreground: call } },
    { scope: ["markup.deleted"], settings: { foreground: keyword } },
  ],
})

export const dark = theme("portask-dark", "dark", {
  ink: "#ededed",
  muted: "#a1a1a1",
  keyword: "#ff6c96",
  string: "#62c073",
  call: "#bf7af0",
  constant: "#52a8ff",
  type: "#52a8ff",
})
export const light = theme("portask-light", "light", {
  ink: "#171717",
  muted: "#666666",
  keyword: "#bd2864",
  string: "#107d32",
  call: "#7820bc",
  constant: "#005ec4",
  type: "#005ec4",
})
