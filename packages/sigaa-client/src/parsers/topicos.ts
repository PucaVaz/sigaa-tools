/**
 * Find activities posted as Tópicos de Aula on a Turma Virtual Principal page.
 * Mirrors sigaa/parsers/topicos.py.
 *
 * Teachers often publish an assignment as a lesson topic, e.g.
 * `Atividade 02 :: HQ ... (21/09/2026 - 23/09/2026)`, instead of a SIGAA
 * Tarefa. Such a topic never reaches the portal event dropdowns or the Tarefas
 * page, and its instructions and links live only in `div.conteudotopico`.
 */
import type { ClassActivity } from "../../../core/src/domain/models.js";
import { type Element, pyStrip } from "../html/soup.js";
import { fold, type Soup } from "./common.js";
import { textAndLinks } from "./links.js";
import { newsPanel } from "./news.js";
import { pageParser } from "./variants.js";

export const ACTIVITY_KIND = "atividade";

const PERIOD_RE = /\(\s*(\d{2}\/\d{2}\/\d{4})\s*-\s*(\d{2}\/\d{2}\/\d{4})\s*\)\s*$/;
// "ATIVIDADE REMOTA" marks a remote lesson, not an assignment, so it is ignored.
// fold() leaves only ASCII, so ASCII word boundaries match Python's.
const REMOTE_LESSON_RE = /\batividade remota\b/g;
const ACTIVITY_RE = /\batividades?\b/;

/** Topics, or the Principal page's news panel when a class has no topics yet. */
function isClassPage(soup: Soup): boolean {
  return soup.select("div.topico-aula").length > 0 || newsPanel(soup) !== null;
}

/** A topic without its heading means the layout changed: skipping it could hide one. */
function everyTopicHasATitle(soup: Soup): boolean {
  return soup.select("div.topico-aula").every(topic => topic.selectOne(".titulo") !== null);
}

/** Lesson topics whose title names an activity, with their text and links. */
export const parseActivityTopics = pageParser(
  "activity_topics",
  {
    matches: isClassPage,
    // Most lesson topics are not activities; a class with none is not a failure.
    empty: () => true,
    validate: (_result, soup) => everyTopicHasATitle(soup),
    name: "class-topic-headings",
  },
  (soup: Soup, idTurma: string): ClassActivity[] => {
    const activities: ClassActivity[] = [];
    for (const topic of soup.select("div.topico-aula")) {
      const heading = topic.selectOne(".titulo");
      if (heading === null) continue;
      const [title, period] = titleAndPeriod(heading.getText(" ", true));
      if (!namesAnActivity(title)) continue;
      const [description, links] = content(topic);
      activities.push({ id_turma: idTurma, kind: ACTIVITY_KIND, title, period, description, links, group: null });
    }
    return activities;
  },
);

function titleAndPeriod(heading: string): [string, string] {
  const match = PERIOD_RE.exec(heading);
  if (!match) return [heading, ""];
  return [pyStrip(heading.slice(0, match.index)), `${match[1]} a ${match[2]}`];
}

function namesAnActivity(title: string): boolean {
  return ACTIVITY_RE.test(fold(title).replace(REMOTE_LESSON_RE, " "));
}

function content(topic: Element): [string, string[]] {
  const body = topic.selectOne(".conteudotopico");
  return body === null ? ["", []] : textAndLinks(body);
}
