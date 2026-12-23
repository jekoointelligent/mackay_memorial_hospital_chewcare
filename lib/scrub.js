// lib/scrub.js — 遮蔽可能含個資或金鑰的內容。前後端共用,不可匯入 Node.js 模組。
// 一定要先遮蔽再截斷:截斷後的半個字串可能認不出來。
export function scrub(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/g, " ")
    // 網址的 query / hash 整段移除,保留堆疊行尾的 :行:欄
    .replace(/(https?:\/\/[^\s?#"'<>()]+)[?#][^\s"'<>]*?((?::\d+:\d+)?\)?)(?=[\s"'<>]|$)/gi, "$1$2")
    .replace(/(\/[\w\-.%/]*)\?[^\s"'<>)]*/g, "$1")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]")
    .replace(/"[^"\n]*"|'[^'\n]*'|「[^」\n]*」/g, "[quoted]")
    .replace(/[A-Za-z0-9_\-+=]{24,}(\.[A-Za-z0-9_\-+=]+)*/g, "[key]")
    .replace(/(?<![A-Za-z])[A-Za-z][1289A-Da-d]\d{8}(?!\d)/g, "[id]") // 身分證 / 居留證號
    .replace(/\+?\d(?:[ -]?\d){7,}/g, "[number]");
}
