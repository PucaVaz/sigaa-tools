/**
 * Parse course materials from the Turma Virtual Principal page (Tópicos de Aula).
 * Mirrors sigaa/parsers/materials.py.
 *
 * Each `div.topico-aula` carries a `.titulo` heading and `div.item` rows. A
 * file row's anchor postbacks `formAva` to download the upload; a link row's
 * anchor is a plain external href. The view-scoped JSF field in the onclick changes
 * between renders, so downloads re-parse the live page and match on the stable
 * material id rather than caching the field.
 */
import type { Material } from "../../../core/src/domain/models.js";
import { type Element, parseHtml, pyStrip } from "../html/soup.js";
import { jsfParams, type Soup } from "./common.js";
import { newsPanel } from "./news.js";
import { pageParser } from "./variants.js";

// jsfcljs(formAva,{'<field>':'<field>','id':'<material_id>'},'_blank')
const DOWNLOAD_RE = /jsfcljs\([^,]+,\{'([^']+)':'[^']+','id':'(\d+)'\}/;
const FILE_MARKER = "idInserirMaterialArquivo";
// UFG (SIGAA 4.2.651) appends a per-file 'key' after the id; the download
// postback must replay it. No other extra parameter has been observed.
const FILE_EXTRAS = new Set(["key"]);
const DIGITS_RE = /^\d+$/;
const EXTERNAL_PREFIX = "http";
const FILE_KIND = "file";
const LINK_KIND = "link";
const DOWNLOAD_FORM = "formAva";

// Map the download response's content-type to a file extension.
const EXT_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ["application/pdf", ".pdf"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", ".pptx"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"],
  ["application/vnd.ms-powerpoint", ".ppt"],
  ["application/msword", ".doc"],
  ["application/zip", ".zip"],
  ["text/plain", ".txt"],
]);
const UNSAFE_RE = /[/\\:*?"<>|]+/g;
const EDGE_DOTS_RE = /^\.+|\.+$/g;
const DISPOSITION_FILENAME_RE = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/;
const FALLBACK_FILENAME = "material";

type FilePostback = [field: string, materialId: string, extras: Record<string, string>];

/** `[field, materialId, extra params]` of a file anchor's jsfcljs call. */
function filePostback(onclick: string): FilePostback | null {
  const match = DOWNLOAD_RE.exec(onclick);
  if (match) return [match[1], match[2], {}];
  const params = jsfParams(onclick);
  const field = Object.entries(params).find(([key, value]) => key === value && key.includes(FILE_MARKER))?.[0];
  const materialId = params.id ?? "";
  const extras = Object.fromEntries(Object.entries(params).filter(([key]) => key !== field && key !== "id"));
  const extraNames = Object.keys(extras);
  if (field && DIGITS_RE.test(materialId) && extraNames.length > 0 && extraNames.every(name => FILE_EXTRAS.has(name))) {
    return [field, materialId, extras];
  }
  return null;
}

/**
 * Whether a topic item is an uploaded file or an external link.
 *
 * Only these two kinds were ever read. Tarefas, fóruns, questionários,
 * conteúdo pages and items without an anchor share the topic list and are
 * skipped by design, so they are not counted either.
 */
function isMaterial(item: Element): boolean {
  const anchor = item.find("a");
  if (!anchor) return false;
  return anchor.attr("onclick").includes(FILE_MARKER) || anchor.attr("href").startsWith(EXTERNAL_PREFIX);
}

function materialItems(soup: Soup): Element[] {
  return soup.select("div.topico-aula div.item").filter(isMaterial);
}

/** Topics, or the Principal page's news panel when a class has no topics yet. */
function isClassPage(soup: Soup): boolean {
  return soup.select("div.topico-aula").length > 0 || newsPanel(soup) !== null;
}

export const parseMaterials = pageParser(
  "materials",
  {
    matches: isClassPage,
    empty: soup => materialItems(soup).length === 0,
    // A file or link item that then fails to parse still raises.
    validate: (result, soup) => result.length === materialItems(soup).length,
    name: "class-topic-items",
  },
  (soup: Soup, idTurma: string): Material[] => {
    const materials: Material[] = [];
    for (const topic of soup.select("div.topico-aula")) {
      const titulo = topic.selectOne(".titulo");
      const topicName = titulo ? titulo.getText(" ", true) : "";
      for (const item of topic.select("div.item")) {
        const material = itemMaterial(item, idTurma, topicName);
        if (material) materials.push(material);
      }
    }
    return materials;
  },
);

function itemMaterial(item: Element, idTurma: string, topic: string): Material | null {
  const anchor = item.find("a");
  if (!anchor) return null;
  const title = anchor.getText(" ", true);
  const onclick = anchor.attr("onclick");
  const href = anchor.attr("href");
  if (onclick.includes(FILE_MARKER)) {
    const postback = filePostback(onclick);
    return postback ? { id: postback[1], id_turma: idTurma, topic, title, kind: FILE_KIND, url: null } : null;
  }
  if (href.startsWith(EXTERNAL_PREFIX)) return { id: href, id_turma: idTurma, topic, title, kind: LINK_KIND, url: href };
  return null;
}

/** Build the formAva POST fields that stream one uploaded material's bytes. */
export function buildDownloadPostback(turmaHtml: string, materialId: string, viewstate: string): Record<string, string> | null {
  for (const anchor of parseHtml(turmaHtml).select(`a[onclick*='${FILE_MARKER}']`)) {
    const postback = filePostback(anchor.attr("onclick"));
    if (postback && postback[1] === materialId) {
      const [field, , extras] = postback;
      return {
        [DOWNLOAD_FORM]: DOWNLOAD_FORM,
        [field]: field,
        id: materialId,
        ...extras,
        "javax.faces.ViewState": viewstate,
      };
    }
  }
  return null;
}

/** Pick a download filename: server-supplied if present, else title + ext. */
export function filenameFor(title: string, contentType: string | null, contentDisposition: string | null): string {
  if (contentDisposition) {
    const match = DISPOSITION_FILENAME_RE.exec(contentDisposition);
    if (match) return sanitize(pyStrip(match[1]));
  }
  let base = sanitize(title) || FALLBACK_FILENAME;
  const ext = EXT_BY_TYPE.get(pyStrip((contentType ?? "").split(";")[0]).toLowerCase()) ?? "";
  if (ext && !base.toLowerCase().endsWith(ext)) base += ext;
  return base;
}

function sanitize(name: string): string {
  return pyStrip(name.replace(UNSAFE_RE, "_")).replace(EDGE_DOTS_RE, "");
}
