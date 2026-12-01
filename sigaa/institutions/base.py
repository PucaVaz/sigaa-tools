"""Institution data and the navigation boundary shared by all SIGAA forks."""
from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Protocol, TYPE_CHECKING
from urllib.parse import urlsplit

if TYPE_CHECKING:
    from ..http import Session
    from ..models import Turma


class MenuLabel(StrEnum):
    GRADES = "grades"
    ENROLL = "enroll"
    TURMA_GRADES = "turma_grades"
    ATTENDANCE = "attendance"
    PLAN = "plan"
    PARTICIPANTS = "participants"
    HISTORICO = "historico"
    DECLARACAO_VINCULO = "declaracao_vinculo"
    ATESTADO = "atestado"
    EXTENSION_DOCS = "extension_docs"
    TASK_LIST = "task_list"
    OPPORTUNITIES = "opportunities"


class Capability(StrEnum):
    CALENDAR = "calendar"
    PORTAL = "portal"
    NEWS = "news"
    MATERIALS = "materials"
    GRADES = "grades"
    ATTENDANCE = "attendance"
    PLAN = "plan"
    PARTICIPANTS = "participants"
    # The student roster on the same Participantes page; its layout is probed
    # separately from the teachers' table, so it is declared on its own.
    CLASSMATES = "classmates"
    TASKS = "tasks"
    # Assignments posted as Tópicos de Aula on the class Principal page.
    ACTIVITY_TOPICS = "activity_topics"
    # The class's Tarefas page (Turma Virtual > Atividades > Tarefas).
    TASK_LIST = "task_list"
    CURRICULUM_JSON = "curriculum_json"
    MATRICULA = "matricula"
    EXTENSAO = "extensao"
    # Search extension opportunities and register interest in a selection.
    EXTENSION_SELECTION = "extension_selection"
    DOCUMENTS = "documents"
    SIPAC = "sipac"


@dataclass(frozen=True)
class InstitutionProfile:
    key: str
    label: str
    host: str
    logon_url: str
    portal_entry_url: str
    portal_action_url: str
    ava_url: str
    curriculum_entry_url: str
    curriculum_data_url: str
    matricula_instrucoes_url: str
    matricula_turmas_curriculo_url: str
    auth_marker: str
    login_redirect_marker: str
    keyring_service: str
    slot_times: dict[str, dict[int, str]]
    slot_minutes: int
    menu_labels: dict[MenuLabel, str]
    capabilities: frozenset[Capability]
    # Registered but not yet onboarded from live captures: selectable only with
    # --institution or SIGAA_INSTITUTION, never offered by the setup wizard.
    provisional: bool = False
    # "password" posts the username and password to SIGAA. "session" is for a
    # login behind single sign-on the tool cannot pass (e.g. reCAPTCHA): the
    # student logs in with a browser and the stored secret is that session's
    # Cookie header, never a password.
    auth_mode: str = "password"
    # Cookies identifying an imported browser session. In session mode the
    # stored secret must carry them; in password mode a stored secret that
    # names them (``JSESSIONID=...``) is refused instead of sent.
    session_cookie_names: frozenset[str] = frozenset()
    # Single sign-on hosts SIGAA bounces an expired session to. A redirect there
    # is never followed; it means the session is gone (stage ``auth``).
    sso_hosts: frozenset[str] = frozenset()
    # Hosts SIGAA redirects file downloads to (a separate file server). They
    # pass the same HTTPS/port/credential checks as the main host.
    file_hosts: frozenset[str] = frozenset()
    # Charset the institution decodes form posts in. Only free text needs it:
    # ids, labels copied from a page and ViewState are ASCII in any charset.
    form_charset: str = "utf-8"

    def require(self, capability: Capability) -> None:
        from ..errors import UnsupportedFeatureError
        if capability not in self.capabilities:
            raise UnsupportedFeatureError(f"{self.key}: unsupported feature {capability.value}")

    def validate_url(self, url: str) -> None:
        from ..errors import SsoRedirectError, UnsafeUrlError
        target, origin = urlsplit(str(url)), urlsplit(self.host)
        if target.hostname in self.sso_hosts:
            raise SsoRedirectError(target.hostname)
        if target.scheme != "https":
            reason = "is not HTTPS"
        elif target.hostname != origin.hostname and target.hostname not in self.file_hosts:
            reason = f"is outside {origin.hostname}"
        elif target.port not in (None, 443):
            reason = "uses a non-default port"
        elif target.username or target.password:
            reason = "embeds credentials"
        else:
            return
        raise UnsafeUrlError(target.scheme, target.hostname, target.port, reason)


class Navigator(Protocol):
    def login(self, session: Session) -> str: ...
    def looks_logged_out(self, text: str, url: str = "") -> bool: ...
    # Whether a page is the authenticated student portal. Forks land on different
    # pages and mark sign-out differently, so a replayed session is judged here.
    def portal_reached(self, text: str, url: str = "") -> bool: ...
    def portal_menu_post(self, session: Session, portal: str, label: str) -> str: ...
    def enter_turma(self, session: Session, portal: str, turma: Turma) -> str: ...
    def turma_menu_post(self, session: Session, principal: str, label: str) -> str: ...
    def open_event(self, session: Session, portal: str, event_id: str) -> str: ...


@dataclass(frozen=True)
class Institution:
    profile: InstitutionProfile
    navigator: Navigator
