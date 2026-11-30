import { decodeHTML } from "entities";
import { marked, Renderer, type Tokens } from "marked";

/** Render Markdown for speech without rewriting literal text or treating raw HTML as executable. */
class SpeechRenderer extends Renderer {
  override space() { return "\n"; }
  override br() { return "\n"; }
  override hr() { return "\n"; }
  override def() { return ""; }
  override checkbox({ checked }: Tokens.Checkbox) { return checked ? "Done: " : "Not done: "; }

  override heading({ tokens }: Tokens.Heading) { return `${this.parser.parseInline(tokens)}\n`; }
  override paragraph({ tokens }: Tokens.Paragraph) { return `${this.parser.parseInline(tokens)}\n`; }
  override blockquote({ tokens }: Tokens.Blockquote) { return `\n${this.parser.parse(tokens)}\n`; }
  override code({ text }: Tokens.Code) { return `\n${text}\n`; }
  override codespan({ text }: Tokens.Codespan) { return text; }
  override html({ raw }: Tokens.HTML | Tokens.Tag) { return raw; }

  override list({ items, ordered, start }: Tokens.List) {
    const content = items.map((item, index) =>
      `${ordered ? `${Number(start) + index}. ` : ""}${this.listitem(item)}`,
    ).join("\n");
    return `\n${content}\n`;
  }

  override listitem({ tokens }: Tokens.ListItem) { return this.parser.parse(tokens).trim(); }

  override table({ header, rows }: Tokens.Table) {
    const content = [header, ...rows].map((row) => row.map((cell) => this.tablecell(cell)).join("; ")).join("\n");
    return `\n${content}\n`;
  }

  override tablecell({ tokens }: Tokens.TableCell) { return this.parser.parseInline(tokens); }
  override strong({ tokens }: Tokens.Strong) { return this.parser.parseInline(tokens); }
  override em({ tokens }: Tokens.Em) { return this.parser.parseInline(tokens); }
  override del({ tokens }: Tokens.Del) { return this.parser.parseInline(tokens); }
  override image({ tokens }: Tokens.Image) { return this.parser.parseInline(tokens); }
  override link({ tokens, text, autolink }: Tokens.Link) {
    return autolink ? text : this.parser.parseInline(tokens);
  }

  override text(token: Tokens.Text | Tokens.Escape) {
    if (token.type === "escape") return token.text;
    return token.tokens ? this.parser.parseInline(token.tokens) : decodeHTML(token.text);
  }
}

export function speechText(text: string): string {
  return marked.parse(text, { async: false, renderer: new SpeechRenderer() }).trim();
}
