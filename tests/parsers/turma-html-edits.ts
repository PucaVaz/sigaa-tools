// String edits that reproduce the BeautifulSoup tree edits of the Python
// tests, so both implementations parse the same edited page.

const FIRST_CELL_RE = /(<tr[^>]*>\s*)(<t([hd])[\s>][\s\S]*?<\/t\3>)([\s\S]*?)(<\/tr>)/g;

/** Move each row's first cell to the end of the row. */
export function rotateFirstCell(html: string): string {
  return html.replace(FIRST_CELL_RE, "$1$4$2$5");
}

/** Insert markup right after the opening `<body>` tag. */
export function prependToBody(html: string, markup: string): string {
  return html.replace(/<body[^>]*>/, opening => opening + markup);
}

/** Insert markup right before the closing `</body>` tag. */
export function appendToBody(html: string, markup: string): string {
  return html.replace("</body>", `${markup}</body>`);
}

/** The generic unrecognized page of tests/test_parser_contract.py. */
export const NEW_LAYOUT_PAGE = '<html><table class="new-layout"><tr><td>Unexpected</td></tr></table></html>';
