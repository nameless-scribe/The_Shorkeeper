/**
 * Legacy enriched messages may still reach voice/tests/domain parsers. Attachment
 * text is evidence, never shortcut authority. Desktop IPC supplies the original
 * user text separately so filenames (including newlines) need not be parsed.
 */
export function getUserIntentText(message: string): string {
  // Without a separate original body, do not guess which side of a textual
  // marker is authoritative: the user can also quote a marker in an example.
  if (/\[用户已上传以下文件到工作区\]|\[工作区附件(?:已解析|解析失败)\]/.test(message)) return '';
  return message.trim();
}

/** Ambiguous or compound language belongs in the normal agent conversation. */
export function isAmbiguousShortcut(text: string): boolean {
  return /^(?:(?:请|麻烦|帮我|给我)\s*)?(?:不要|别|不用|无需|不必|不想|不能|禁止)/.test(text)
    || /(?:如何|怎么|为什么|什么是|是什么意思|解释|说明|示例|例如|假如|假设|如果|能不能|是否|能否|然后|同时|另外|并且|还要|再帮)|[“”「」『』"`\n]|^\s*>/.test(text);
}
