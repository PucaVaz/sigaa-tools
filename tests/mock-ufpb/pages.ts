/**
 * Pages the mock UFPB serves, assembled from the sanitized fixtures.
 *
 * The fixtures are minimized single-purpose pages: none carries the portal
 * sidebar, the Turma Virtual menu or the turma header SIGAA renders around
 * them. Those pieces are added here from public class-level data only (menu
 * labels, component codes), never from a live capture.
 */
import { readFixture } from "../support/parser-parity.js";

/** Turma Virtual menu labels (UFPB profile) and the JSF field each one posts. */
export const TURMA_MENU: ReadonlyArray<readonly [label: string, field: string]> = [
  ["Ver Notas", "formMenu:j_id_jsp_311393315_97"],
  ["Frequência", "formMenu:j_id_jsp_311393315_98"],
  ["Plano de Curso", "formMenu:j_id_jsp_311393315_99"],
  ["Participantes", "formMenu:j_id_jsp_311393315_100"],
  ["Tarefas", "formMenu:j_id_jsp_311393315_101"],
];

export const PORTAL_MENU_FORM = "j_id_jsp_987654321_1";

/** Portal sidebar labels (UFPB profile) and the JSF field each one posts. */
export const PORTAL_MENU: ReadonlyArray<readonly [label: string, field: string]> = [
  ["Minhas Notas", `${PORTAL_MENU_FORM}:grades`],
  ["Realizar Matrícula", `${PORTAL_MENU_FORM}:enroll`],
  ["Histórico acadêmico", `${PORTAL_MENU_FORM}:history`],
  ["Declaração de vínculo", `${PORTAL_MENU_FORM}:declaration`],
  ["Atestado de matrícula", `${PORTAL_MENU_FORM}:certificate`],
  ["Certificados e Declarações", `${PORTAL_MENU_FORM}:extension`],
  ["Inscrever-se em Seleção de Projeto de Ensino", `${PORTAL_MENU_FORM}:opportunities`],
];

const PORTAL_VIEWSTATE = "j_id1";
const TURMA_MENU_VIEWSTATE = "j_id2";

function jsfAnchor(form: string, field: string, label: string): string {
  return `<a href="#" onclick="if(typeof jsfcljs == 'function'){jsfcljs(document.getElementById('${form}'),`
    + `{'${field}':'${field}'},'');}return false">${label}</a>`;
}

const BODY_RE = /<body[^>]*>([\s\S]*)<\/body>/;

/** The markup between `<body>` and `</body>`; a fragment fixture is used whole. */
export function bodyOf(html: string): string {
  return BODY_RE.exec(html)?.[1] ?? html;
}

function page(title: string, body: string): string {
  return `<!DOCTYPE html>\n<html lang="pt-br">\n<head><title>${title}</title></head>\n<body>\n${body}\n</body>\n</html>\n`;
}

/** The portal fixture plus a sidebar form holding every UFPB menu item. */
export function portalPage(fixture: string): string {
  const anchors = PORTAL_MENU.map(([label, field]) => jsfAnchor(PORTAL_MENU_FORM, field, label)).join("\n");
  const sidebar = `<form id="${PORTAL_MENU_FORM}" name="${PORTAL_MENU_FORM}" method="post"`
    + ` action="/sigaa/portais/discente/beta/discente.jsf">\n`
    + `<input type="hidden" name="${PORTAL_MENU_FORM}" value="${PORTAL_MENU_FORM}" />\n`
    + `<input type="hidden" name="subsistema" value="12100" />\n`
    + `<input type="hidden" name="javax.faces.ViewState" value="${PORTAL_VIEWSTATE}" />\n${anchors}\n</form>`;
  return page("SIGAA", `${bodyOf(readFixture(fixture))}\n${sidebar}`);
}

/** SIGAA's Turma Virtual header: `<p id="linkCodigoTurma">CODE - </p>`. */
function turmaHeader(code: string): string {
  return `<p id="linkCodigoTurma" style="display:inline-block;font-weight:bold;">${code} - </p>`;
}

function turmaMenu(): string {
  const anchors = TURMA_MENU.map(([label, field]) => jsfAnchor("formMenu", field, label)).join("\n");
  return `<form id="formMenu" name="formMenu" method="post" action="/sigaa/ava/index.jsf">\n${anchors}\n`
    + `<input type="hidden" name="javax.faces.ViewState" value="${TURMA_MENU_VIEWSTATE}" />\n</form>`;
}

/** A turma Principal page: header, menu, then the bodies of the given fixtures. */
export function principalPage(code: string, fixtures: readonly string[]): string {
  const parts = fixtures.map(name => bodyOf(readFixture(name)));
  return page("SIGAA - Turma Virtual", [turmaHeader(code), turmaMenu(), ...parts].join("\n"));
}

/** A Turma Virtual menu or detail page: the fixture with the turma header added. */
export function turmaScopedPage(code: string, html: string): string {
  return page("SIGAA - Turma Virtual", `${turmaHeader(code)}\n${bodyOf(html)}`);
}

/** Synthetic news body for an announcement the fixtures list without a body page. */
export function newsBodyPage(newsId: string, title: string, date: string, text: string): string {
  return page("SIGAA - Turma Virtual", `<a href="#">Sair do SIGAA</a>
<div id="conteudo" class="ui-layout-center">
<form id="j_id_jsp_900000001_230" name="j_id_jsp_900000001_230" method="post" action="/sigaa/ava/NoticiaTurma/mostrar.jsf">
<fieldset>
<legend>Visualiza&#231;&#227;o de Not&#237;cia</legend>
<ul class="form">
<li><label>T&#237;tulo:</label><span style="padding-left:20px;">${title}</span></li>
<li><label>Data:</label><span style="padding-left:20px;">${date}</span></li>
<li><table><tr><th>Texto:</th><td><div style="padding-left:20px;"><p>${text}</p></div></td></tr></table></li>
</ul>
<input type="hidden" name="id" value="${newsId}"/>
</fieldset>
<input type="hidden" name="javax.faces.ViewState" value="j_id4" />
</form>
</div>`);
}

/** An authenticated page with nothing else on it (the curriculum shell, the empty Turma Virtual). */
export function shellPage(title: string): string {
  return page(title, '<a href="#">Sair do SIGAA</a>\n<div id="conteudo"></div>');
}

// Synthetic: the real dead-session page is a small public shell without
// "Sair do SIGAA", a login form or a logon.jsf link.
export const PUBLIC_AREA_PAGE = page("SIGAA", "");

/** Matrícula: Portal -> Realizar Matrícula shows the instructions page. */
export function matriculaInstructionsPage(): string {
  return page("SIGAA", `<a href="#">Sair do SIGAA</a>
<form id="form" name="form" method="post" action="/sigaa/graduacao/matricula/instrucoes.jsf">
<input type="hidden" name="form" value="form" />
<input type="submit" name="form:btnIniciarSolicit" value="Iniciar Seleção de Turmas" />
<input type="hidden" name="javax.faces.ViewState" value="j_id5" />
</form>`);
}

/** Turmas Abertas do Currículo, laid out like tests/test_matricula.py's PAGE. */
export function matriculaCurriculumPage(): string {
  return page("SIGAA", `<a href="#">Sair do SIGAA</a>
<form id="formTurmasCurriculo" name="formTurmasCurriculo" method="post" action="/sigaa/graduacao/matricula/turmas_curriculo.jsf">
<table>
<tr><td>1º Nível</td></tr>
<tr><td><img src="/sigaa/img/graduacao/matriculas/matricula_permitida.png"/></td>
    <td>* DSCO00022 - SISTEMAS DISTRIBUÍDOS (Obrig. Currículo)</td></tr>
<tr><td><input type="checkbox" name="selecaoTurmas" value="369279" id="cc_1t_01s_1CHK'_temReservas'"/></td>
    <td>Turma 01</td><td>DOCENTE DE EXEMPLO</td><td>35M45</td><td>SALA 1</td><td>60 alunos</td></tr>
<tr><td><img src="/sigaa/img/graduacao/matriculas/matricula_negada.png"/></td>
    <td>* 1404138 - LINGUA INGLESA I (Optativa)</td></tr>
<tr><td><input type="checkbox" name="selecaoTurmas" value="369164" id="cc_2t_01s_1CHK"/></td>
    <td>Turma 02</td><td>DOCENTE DE EXEMPLO</td><td>7M1 35N34</td><td>CAE 110</td><td>40 alunos</td></tr>
</table>
<input type="submit" name="formTurmasCurriculo:btaoSelecionarTurmas" value="Adicionar Turmas Selecionadas" />
<input type="hidden" name="javax.faces.ViewState" value="j_id6" />
</form>`);
}

export function matriculaSelectedPage(): string {
  return page("SIGAA", `<a href="#">Sair do SIGAA</a>
<div class="info">As seguintes turmas foram selecionadas com sucesso: DSCO00022 - Turma 01.</div>
<form id="formBotoesSuperiores" name="formBotoesSuperiores" method="post" action="/sigaa/graduacao/matricula/turmas_selecionadas.jsf">
<input type="submit" name="formBotoesSuperiores:botaoSubmissao" value="Confirmar Matrículas" />
<input type="hidden" name="javax.faces.ViewState" value="j_id7" />
</form>`);
}

export function matriculaReceiptPage(): string {
  return page("SIGAA", '<a href="#">Sair do SIGAA</a>\n<p>Solicitação de Matrícula N° 633511 Imprimir</p>');
}

/** Bytes standing in for a PDF: only the magic number and media type are checked. */
export function syntheticPdf(label: string): Buffer {
  return Buffer.from(`%PDF-1.4\n% synthetic ${label} for the mock UFPB server\n%%EOF\n`, "latin1");
}
