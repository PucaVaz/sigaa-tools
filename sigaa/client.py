"""High-level SIGAA client: ties the session to parsers, returns domain models."""

from __future__ import annotations

import hashlib
import re
from dataclasses import replace
from decimal import Decimal
from urllib.parse import urljoin

import httpx

from .documents import (
    ATESTADO_MATRICULA,
    DECLARACAO_VINCULO,
    HISTORICO,
    AcademicDocument,
    AcademicDocumentError,
    document_spec,
    validate_academic_document,
)
from .errors import NavigationError, WrongTurmaError
from .http import AuthError, Session, extract_viewstate
from .institutions import Capability, MenuLabel, get
from .models import (
    Attendance,
    ClassActivity,
    Classmate,
    CoursePlan,
    CurriculumStatus,
    Deadline,
    ExtensionOpportunity,
    ExtensionParticipation,
    ExtensionRegistration,
    ExtensionSelectionForm,
    Grade,
    Material,
    NewsItem,
    Professor,
    Student,
    Turma,
    TurmaGrade,
)
from .parsers import attendance as attendance_parser
from .parsers import curriculum as curriculum_parser
from .parsers import extensao as extensao_parser
from .parsers import grades as grades_parser
from .parsers import plano as plano_parser
from .parsers import materials as materials_parser
from .parsers import news as news_parser
from .parsers import participantes as participantes_parser
from .parsers import portal as portal_parser
from .parsers import selecao_extensao as selecao_parser
from .parsers import tarefa as tarefa_parser
from .parsers import tarefa_list as tarefa_list_parser
from .parsers import topicos as topicos_parser
from .parsers import transcript as transcript_parser
from .parsers.turma_header import displayed_turma_code


def _require_turma(html: str, turma: Turma) -> str:
    """Return ``html`` unless its header names a turma other than ``turma``.

    A page with no turma header, or a turma with no known code, cannot be
    checked and is left to its parser.
    """
    displayed = displayed_turma_code(html)
    if turma.code and displayed and displayed.casefold() != turma.code.casefold():
        raise WrongTurmaError(turma.code, displayed)
    return html


class SigaaClient:
    def __init__(
        self,
        username: str,
        password: str,
        *,
        timeout: float | httpx.Timeout = 30.0,
        institution: str | None = None,
    ):
        provider = get(institution)
        self.profile = provider.profile
        self.navigator = provider.navigator
        self._session = Session(
            username,
            password,
            timeout=timeout,
            profile=self.profile,
            navigator=self.navigator,
        )
        self._portal_html: str | None = None
        self._spent_principals: set[str] = set()

    def _portal(self) -> str:
        if self._portal_html is None:
            self._portal_html = self._session.login()
        return self._portal_html

    def get_student(self) -> Student:
        self.profile.require(Capability.PORTAL)
        return portal_parser.parse_student(self._portal())

    def list_turmas(self) -> list[Turma]:
        self.profile.require(Capability.PORTAL)
        return portal_parser.parse_turmas(self._portal())

    def list_deadlines(self) -> list[Deadline]:
        """Assessment/task deadlines (already present in the portal HTML)."""
        self.profile.require(Capability.PORTAL)
        return portal_parser.parse_deadlines(self._portal())

    def get_grades(self) -> list[Grade]:
        self.profile.require(Capability.GRADES)
        html = self._portal_menu_post(self.profile.menu_labels[MenuLabel.GRADES])
        return grades_parser.parse_grades(html)

    def list_extension_participations(self) -> list[ExtensionParticipation]:
        """Extension participations and which of their documents can be issued now.

        Read-only: opens the 'Certificados e Declarações' page and never
        triggers a declaration or certificate emission.
        """
        self.profile.require(Capability.EXTENSAO)
        html = self._portal_menu_post(self.profile.menu_labels[MenuLabel.EXTENSION_DOCS])
        return extensao_parser.parse_extension_participations(html)

    def search_extension_opportunities(self, year: int | None = None) -> str:
        """Search the extension opportunities; return the results page HTML.

        Read-only. ``year`` defaults to the one SIGAA pre-fills (the current
        year). The results page lists every extension action of that year, so
        the answer is large and slow: give the client a generous timeout.
        """
        self.profile.require(Capability.EXTENSION_SELECTION)
        search_page = self._portal_menu_post(self.profile.menu_labels[MenuLabel.OPPORTUNITIES])
        action, fields = selecao_parser.build_search_postback(search_page, year)
        return self._session.post(self._form_url(action), fields)

    def list_extension_opportunities(
        self, year: int | None = None, results_html: str | None = None
    ) -> list[ExtensionOpportunity]:
        """Extension opportunities listed for a year."""
        html = results_html or self.search_extension_opportunities(year)
        return selecao_parser.parse_opportunities(html)

    def open_extension_selection(
        self, opportunity_id: str, year: int | None = None, results_html: str | None = None
    ) -> str:
        """Open one opportunity's confirmation form; return its HTML.

        Nothing is submitted: this is the page a student reads before pressing
        'Registrar-se como Interessado'. Parse it with
        :func:`sigaa.parsers.selecao_extensao.parse_selection_form`.
        """
        self.profile.require(Capability.EXTENSION_SELECTION)
        html = results_html or self.search_extension_opportunities(year)
        action, fields = selecao_parser.build_apply_postback(html, opportunity_id)
        return self._session.post(self._form_url(action), fields)

    def describe_extension_selection(self, selection_html: str) -> ExtensionSelectionForm:
        """The extension action a confirmation form belongs to."""
        return selecao_parser.parse_selection_form(selection_html)

    def register_extension_interest(
        self, selection_html: str, qualifications: str, lattes_url: str | None = None
    ) -> ExtensionRegistration:
        """Press 'Registrar-se como Interessado' on a confirmation form.

        Writes to SIGAA: the student becomes a candidate in the action's
        selection and the coordinator sees the qualifications text.
        """
        self.profile.require(Capability.EXTENSION_SELECTION)
        if not qualifications.strip():
            raise ValueError("qualifications text is required by SIGAA")
        action, fields = selecao_parser.build_registration_postback(
            selection_html, qualifications.strip(), (lattes_url or "").strip() or None
        )
        receipt = self._session.post(
            self._form_url(action), fields, charset=self.profile.form_charset
        )
        return selecao_parser.parse_registration_result(receipt)

    def _form_url(self, action: str) -> str:
        """Absolute URL of a form action; the session refuses any other origin."""
        return urljoin(self.profile.host, action.split(";", 1)[0])

    def open_matricula_curriculo(self) -> str:
        """Navigate Portal -> Realizar Matrícula -> Iniciar Seleção; return the
        'Turmas Abertas do Currículo' page HTML."""
        self.profile.require(Capability.MATRICULA)
        intro = self._portal_menu_post(self.profile.menu_labels[MenuLabel.ENROLL])
        return self._session.post(
            self.profile.matricula_instrucoes_url,
            {
                "form": "form",
                "form:btnIniciarSolicit": "x",
                "javax.faces.ViewState": extract_viewstate(intro),
            },
        )

    def list_open_turmas(self, curriculo_html: str | None = None):
        """Open sections offered for the student's curriculum."""
        from .parsers import matricula as matricula_parser

        html = curriculo_html or self.open_matricula_curriculo()
        return matricula_parser.parse_open_turmas(html)

    def select_matricula_turmas(self, turma_ids: list[str], curriculo_html: str | None = None) -> str:
        """Add sections to the enrollment request (not yet confirmed).

        Returns the 'Turmas Selecionadas' page HTML; feedback messages on it
        report which sections were accepted or rejected.
        """
        self.profile.require(Capability.MATRICULA)
        html = curriculo_html or self.open_matricula_curriculo()
        form_match = re.search(
            r'<form id="([^"]+)"[^>]*>(?:(?!</form>).)*?name="selecaoTurmas"', html, re.S
        )
        if not form_match:
            raise ValueError("selection form not found on the matrícula page")
        form = form_match.group(1)
        return self._session.post(
            self.profile.matricula_turmas_curriculo_url,
            {
                form: form,
                f"{form}:btaoSelecionarTurmas": f"{form}:btaoSelecionarTurmas",
                "javax.faces.ViewState": extract_viewstate(html),
                "selecaoTurmas": turma_ids,
            },
        )

    def confirm_matricula(self, selecionadas_html: str) -> str:
        """Press CONFIRMAR MATRÍCULAS on the 'Turmas Selecionadas' page.

        Submits the enrollment request for processing. Returns the receipt
        page HTML (contains the Solicitação de Matrícula number).
        """
        self.profile.require(Capability.MATRICULA)
        form = "formBotoesSuperiores"
        return self._session.post(
            self.profile.matricula_turmas_curriculo_url.replace(
                "turmas_curriculo.jsf", "turmas_selecionadas.jsf"
            ),
            {
                form: form,
                f"{form}:botaoSubmissao": f"{form}:botaoSubmissao",
                "javax.faces.ViewState": extract_viewstate(selecionadas_html),
            },
        )

    def get_cra(self) -> Decimal:
        """Return the official CRA recorded in the academic transcript."""
        return transcript_parser.parse_cra_pdf(self.get_historico_pdf())

    def get_curriculum_status(
        self,
        *,
        include_cra: bool = True,
    ) -> CurriculumStatus:
        """Return live curriculum progress and, by default, the official CRA.

        SIGAA renders a curriculum shell and then fetches its JSON payload. A
        fresh login changes the active student context, so an invalid/auth
        response retries the complete two-request flow once.
        """
        self.profile.require(Capability.CURRICULUM_JSON)
        status: CurriculumStatus | None = None
        for attempt in range(2):
            try:
                self._session.get(self.profile.curriculum_entry_url)
                payload = self._session.get(self.profile.curriculum_data_url)
                status = curriculum_parser.parse_curriculum(payload)
                break
            except (AuthError, curriculum_parser.CurriculumDataError):
                if attempt == 1:
                    raise
                self._portal_html = self._session.login()

        if status is None:  # pragma: no cover - loop either succeeds or raises
            raise curriculum_parser.CurriculumDataError(
                "Invalid curriculum response"
            )
        if not include_cra:
            return replace(status, cra_source="not_requested")

        try:
            cra = self.get_cra()
        except transcript_parser.CraUnavailableError:
            return status
        return replace(
            status,
            cra=cra,
            cra_source="academic_transcript",
        )

    def get_historico_pdf(self) -> bytes:
        """Download the full academic transcript (Histórico) as a PDF."""
        return self.download_academic_document(HISTORICO).content

    def get_declaracao_vinculo_pdf(self) -> bytes:
        """Download the current enrollment declaration as a PDF."""
        return self.download_academic_document(DECLARACAO_VINCULO).content

    def get_atestado_matricula_html(self) -> bytes:
        """Download the enrollment certificate as printable HTML."""
        return self.download_academic_document(ATESTADO_MATRICULA).content

    def download_academic_document(self, kind: str) -> AcademicDocument:
        """Download and validate one document exposed on the student portal.

        A session refresh changes the JSF component ids and ViewState.  If the
        first response is an auth bounce or an unexpected page, log in once more
        and rebuild the payload from the newly rendered portal before retrying.
        """
        self.profile.require(Capability.DOCUMENTS)
        spec = document_spec(kind)
        menu_label = self.profile.menu_labels[spec.menu_label]
        for attempt in range(2):
            portal = self._portal()
            fields = portal_parser.build_menu_postback(portal, menu_label)
            if fields is None:
                raise NavigationError(f"portal document menu item not found: {menu_label!r}")
            try:
                content, content_type, _ = self._session.post_download(
                    self.profile.portal_action_url,
                    fields,
                    retry_on_auth=False,
                )
                return validate_academic_document(kind, content, content_type, profile=self.profile)
            except (AuthError, AcademicDocumentError):
                if attempt == 1:
                    raise
                self._portal_html = self._session.login()

    def _portal_menu_post(self, link_text: str) -> str:
        """Click a portal sidebar menu item by its visible text via JSF postback."""
        return self.navigator.portal_menu_post(self._session, self._portal(), link_text)

    def enter_turma(self, turma: Turma) -> str:
        try:
            return self._enter_turma_once(turma)
        except WrongTurmaError:
            # After several Turma Virtual pages the cached portal ViewState goes
            # stale and SIGAA keeps answering with the previous turma. A newly
            # rendered portal carries a ViewState the server still honours.
            self._portal_html = self._session.get(self.profile.portal_entry_url)
            return self._enter_turma_once(turma)

    def _enter_turma_once(self, turma: Turma) -> str:
        page = self.navigator.enter_turma(self._session, self._portal(), turma)
        return _require_turma(page, turma)

    def _principal_for_postback(self, turma: Turma, turma_html: str | None) -> str:
        """Return a Principal page that is safe to build one postback from.

        A Turma Virtual postback consumes the server-side navigation state: the
        session moves to the page that was opened, so a second postback built
        from the same cached Principal page is answered with whatever turma the
        session currently sits on -- silently returning another turma's content.
        A cached page may therefore be used exactly once; every later postback
        re-enters the turma first.
        """
        if turma_html:
            digest = hashlib.sha256(turma_html.encode("utf-8", "replace")).hexdigest()
            if digest not in self._spent_principals:
                self._spent_principals.add(digest)
                return turma_html
        return self.enter_turma(turma)

    def _turma_menu_post(self, turma: Turma, link_text: str, turma_html: str | None = None) -> str:
        """Click a Turma Virtual (formMenu) menu item by its visible text.

        Pass ``turma_html`` (an already-fetched Principal page) to skip a redundant
        ``enter_turma`` round-trip -- honoured only for the first postback built
        from that page, see :meth:`_principal_for_postback`.
        """
        principal = self._principal_for_postback(turma, turma_html)
        page = self.navigator.turma_menu_post(self._session, principal, link_text)
        return _require_turma(page, turma)

    def get_turma_grades(self, turma: Turma, turma_html: str | None = None) -> TurmaGrade | None:
        """Per-turma grade report (Ver Notas), linked to the turma."""
        self.profile.require(Capability.GRADES)
        label = self.profile.menu_labels[MenuLabel.TURMA_GRADES]
        html = self._turma_menu_post(turma, label, turma_html)
        return grades_parser.parse_turma_grades(html, turma.id_turma)

    def get_attendance(self, turma: Turma, turma_html: str | None = None) -> Attendance | None:
        """Per-date attendance map (Frequência)."""
        self.profile.require(Capability.ATTENDANCE)
        label = self.profile.menu_labels[MenuLabel.ATTENDANCE]
        html = self._turma_menu_post(turma, label, turma_html)
        return attendance_parser.parse_attendance(html, turma.id_turma)

    def get_course_plan(self, turma: Turma, turma_html: str | None = None) -> CoursePlan | None:
        """Plano de Curso: class schedule (cronograma) and evaluation dates."""
        self.profile.require(Capability.PLAN)
        label = self.profile.menu_labels[MenuLabel.PLAN]
        html = self._turma_menu_post(turma, label, turma_html)
        return plano_parser.parse_course_plan(html, turma.id_turma)

    def list_professors(self, turma: Turma, turma_html: str | None = None) -> list[Professor]:
        """Teaching staff of a turma (Participantes)."""
        self.profile.require(Capability.PARTICIPANTS)
        label = self.profile.menu_labels[MenuLabel.PARTICIPANTS]
        html = self._turma_menu_post(turma, label, turma_html)
        return participantes_parser.parse_professors(html, turma.id_turma)

    def list_classmates(self, turma: Turma, turma_html: str | None = None) -> list[Classmate]:
        """Names of the students enrolled in a turma (Participantes), read live."""
        self.profile.require(Capability.CLASSMATES)
        label = self.profile.menu_labels[MenuLabel.PARTICIPANTS]
        html = self._turma_menu_post(turma, label, turma_html)
        return participantes_parser.parse_classmates(html, turma.id_turma)

    def list_news(self, turma: Turma, turma_html: str | None = None) -> list[NewsItem]:
        self.profile.require(Capability.NEWS)
        html = turma_html or self.enter_turma(turma)
        return news_parser.parse_news_list(html, turma.id_turma)

    def get_news_body(self, turma: Turma, news_id: str, turma_html: str | None = None) -> str:
        html = self._principal_for_postback(turma, turma_html)
        fields = news_parser.build_body_postback(
            html, news_id, extract_viewstate(html, default="j_id2")
        )
        if fields is None:
            raise NavigationError(f"news body postback not found: {news_id!r}")
        body_html = self._session.post_navigation(self.profile.ava_url, fields)
        return news_parser.parse_news_body(_require_turma(body_html, turma))

    def _open_event(self, event_id: str) -> str:
        """Replay the portal deadline anchor's postback to render the event page."""
        return self.navigator.open_event(self._session, self._portal(), event_id)

    def get_tarefa_body(self, event_id: str) -> dict:
        """Open a portal deadline event (tarefa/atividade) and scrape its details.

        The deadline's portal anchor carries the idTurma, so only the event id is
        needed. Returns the detail rows as a dict. An event page without a detail
        form (e.g. an avaliação) raises ``UnrecognizedPageError``, and an event
        that is no longer on the portal raises ``NavigationError``.
        """
        return tarefa_parser.parse_tarefa_body(self._open_event(event_id))

    def download_tarefa_attachment(self, event_id: str) -> tuple[bytes, str] | None:
        """Download a tarefa's teacher attachment (Arquivo do Professor).

        Returns (bytes, suggested filename), or None if the event has no
        attachment. The filename falls back to the task's own name + extension.
        """
        html = self._open_event(event_id)
        href = tarefa_parser.find_professor_attachment(html)
        if href is None:
            return None
        url = href if href.startswith("http") else self.profile.host + href
        content, content_type, disposition = self._session.get_download(url)
        fields = tarefa_parser.parse_tarefa_body(html) or {}
        title = fields.get("Nome da Tarefa") or f"tarefa-{event_id}"
        filename = materials_parser.filename_for(title, content_type, disposition)
        return content, filename

    def submit_tarefa(self, event_id: str, file_path) -> dict[str, str]:
        """Upload one local file to an already-open SIGAA task form.

        The method sends exactly one multipart request. It never retries a POST,
        because retrying after a connection failure could create a duplicate or
        ambiguous submission.
        """
        html = self._open_event(event_id)
        submission = tarefa_parser.build_submission_form(html)
        action = submission.action
        if not action.startswith("http"):
            action = self.profile.host + action
        response = self._session.post_multipart(
            action, submission.fields, submission.file_field, file_path
        )
        if not re.search(r"\b(enviada|submetida)\b.*\bsucesso\b", response, re.I | re.S):
            raise NavigationError("SIGAA did not explicitly confirm the task submission")
        return {"status": "submitted"}

    def list_activity_topics(
        self, turma: Turma, turma_html: str | None = None
    ) -> list[ClassActivity]:
        """Assignments posted as Tópicos de Aula on the Principal page."""
        self.profile.require(Capability.ACTIVITY_TOPICS)
        html = turma_html or self.enter_turma(turma)
        return topicos_parser.parse_activity_topics(html, turma.id_turma)

    def list_tarefas(self, turma: Turma, turma_html: str | None = None) -> list[ClassActivity]:
        """Every tarefa on the class's Tarefas page, open or closed."""
        self.profile.require(Capability.TASK_LIST)
        label = self.profile.menu_labels[MenuLabel.TASK_LIST]
        html = self._turma_menu_post(turma, label, turma_html)
        return tarefa_list_parser.parse_tarefa_list(html, turma.id_turma)

    def list_materials(self, turma: Turma, turma_html: str | None = None) -> list[Material]:
        self.profile.require(Capability.MATERIALS)
        html = turma_html or self.enter_turma(turma)
        return materials_parser.parse_materials(html, turma.id_turma)

    def download_material(self, turma: Turma, material_id: str) -> tuple[bytes, str]:
        """Download one uploaded material. Returns (bytes, suggested filename)."""
        turma_html = self.enter_turma(turma)
        material = next(
            (m for m in materials_parser.parse_materials(turma_html, turma.id_turma)
             if m.id == material_id),
            None,
        )
        if material is None or material.kind != "file":
            raise ValueError(f"downloadable material {material_id!r} not found in {turma.code}")
        fields = materials_parser.build_download_postback(
            turma_html, material_id, extract_viewstate(turma_html, default="j_id2")
        )
        if fields is None:
            raise ValueError(f"could not build download request for material {material_id!r}")
        content, content_type, disposition = self._session.post_download(
            self.profile.ava_url, fields
        )
        filename = materials_parser.filename_for(material.title, content_type, disposition)
        return content, filename

    def close(self) -> None:
        self._session.close()

    def __enter__(self) -> "SigaaClient":
        return self

    def __exit__(self, *exc) -> None:
        self.close()
