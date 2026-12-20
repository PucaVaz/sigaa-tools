import { test } from "node:test";

import { urljoin, urlparse } from "../../packages/sigaa-client/src/parsers/py-url.js";
import { assertParity, type ParityCase } from "../support/parser-parity.js";

const BASES = ["https://sipac.ufpb.br", "https://sipac.ufpb.br/public/jsp/processos/consulta_processo.jsf?x=1", ""];
const REFERENCES = [
  "/public/jsp/processos/processo_detalhado.jsf?id=123", "processos.jsf", "../a/./b/../c", "./", "..", "?q=2",
  "#frag", "", "//evil.example/x", "https://SIPAC.ufpb.br:443/x", "https://user@sipac.ufpb.br/x",
  "  \t\nhttps://sipac.ufpb.br/a b", "javascript:alert(1)", "http://sipac.ufpb.br/x", "a;p?q#f", "/x;y/z;w",
  "https://evil.com\\@sipac.ufpb.br/", "mailto:x@y", "https://[::1/x",
];

test("Python urljoin and urlparse ports match the reference", t => {
  const cases: ParityCase[] = [
    ...BASES.flatMap(base => REFERENCES.map(reference => ({
      name: `urljoin ${JSON.stringify([base, reference])}`,
      python: { call: "urllib.parse:urljoin", args: [base, reference] },
      typescript: () => urljoin(base, reference),
    }))),
    ...REFERENCES.map(reference => ({
      name: `urlparse ${JSON.stringify(reference)}`,
      python: { call: "urllib.parse:urlparse", args: [reference] },
      typescript: () => {
        const parts = urlparse(reference);
        return [parts.scheme, parts.netloc, parts.path, parts.params, parts.query, parts.fragment];
      },
    })),
  ];
  assertParity(t, cases);
});
