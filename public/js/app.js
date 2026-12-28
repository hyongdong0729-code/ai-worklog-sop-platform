/**
 * 메인 SPA 컨트롤러: 5분 업무일지 에디터, 이월, PII 가드, 주간보고, 정책브리프/레드팀, SOP/인수인계, RAG 검색
 */

import {
  SECURITY_LEVELS,
  scanWorkLogPii,
  maskWorkLogPii
} from './pii-guard.js';
import {
  generateLogId,
  formatLogToStandardMarkdown,
  parseMarkdownToWorkLog
} from './spec-formatter.js';
import {
  downloadMarkdown,
  downloadDocx,
  printMarkdownAsPdf
} from './docx-exporter.js';
import {
  generateWeeklyReport,
  generatePolicyBrief,
  runRedTeamAudit,
  generateSopOrHandover,
  queryKnowledgeBase
} from './ai-engine.js';

const STORAGE_LOGS_KEY = 'aios_worklogs_v1';
const STORAGE_SETTINGS_KEY = 'aios_settings_v1';

const state = {
  serverOnline: false,
  logs: [],
  settings: {
    user: {
      name: '김민수',
      empId: 'EMP104',
      role: '주무관',
      department: '자치행정과',
      team: '주민참여지원팀'
    },
    security: { defaultLevel: 'L2_Internal' },
    ai: { mode: 'local_rule', geminiApiKey: '', geminiModel: 'gemini-2.5-flash', internalEndpoint: '', internalModel: 'local-llm' },
    workAreas: [
      '고향사랑기부제·지정기부',
      '주민참여예산',
      '민원·행정심판',
      '보조금·예산집행',
      '정보공개·기록관리',
      '일반서무·기타'
    ]
  },
  draft: null,
  lastReportMd: '',
  lastBriefMd: '',
  lastBriefTitle: '정책브리프',
  lastSopMd: '',
  lastSopTitle: '업무지침_SOP'
};

// -------------------- Utilities --------------------
function uid(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function todayStr() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDays(dateStr, days) {
  const dt = new Date(dateStr || todayStr());
  dt.setDate(dt.getDate() + days);
  return dt.toISOString().slice(0, 10);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg, type = 'info') {
  const box = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

function openModal(id) {
  document.getElementById(id)?.classList.add('open');
}

function closeModal(id) {
  document.getElementById(id)?.classList.remove('open');
}

/**
 * 마크다운을 리치 HTML로 렌더링 ([가정(검토중)] 노란 하이라이트, [BLOCKER] 빨간 강조, [근거: ...] 출처 배지)
 */
function renderMarkdownHtml(md) {
  const lines = (md || '').replace(/\r\n/g, '\n').split('\n');
  let html = '';
  let inList = false;

  const formatInline = (text) => {
    let s = escapeHtml(text);
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/(\[가정\(검토중\)\]|\[검토중\])/g, '<span class="mark-review">$1</span>');
    s = s.replace(/(\[BLOCKER[^\]]*\]|🔴 High)/g, '<span class="mark-blocker">$1</span>');
    s = s.replace(/(\[근거:[^\]]+\])/g, '<span class="cite-pill">$1</span>');
    return s;
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    const isBullet = /^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line);

    if (!isBullet && inList) {
      html += '</ul>';
      inList = false;
    }

    if (!line.trim()) continue;
    if (line === '---') {
      html += '<hr style="border:none;border-top:1px solid var(--border);margin:14px 0;" />';
      continue;
    }
    if (line.startsWith('# ')) {
      html += `<h1>${formatInline(line.slice(2))}</h1>`;
      continue;
    }
    if (line.startsWith('## ')) {
      html += `<h2>${formatInline(line.slice(3))}</h2>`;
      continue;
    }
    if (line.startsWith('### ')) {
      html += `<h3>${formatInline(line.slice(4))}</h3>`;
      continue;
    }
    if (line.startsWith('> ')) {
      html += `<blockquote>${formatInline(line.slice(2))}</blockquote>`;
      continue;
    }
    if (isBullet) {
      if (!inList) {
        html += '<ul>';
        inList = true;
      }
      let content = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, '');
      content = content.replace(/^\[ \]\s*/, '☐ ').replace(/^\[x\]\s*/i, '☑ ');
      html += `<li>${formatInline(content)}</li>`;
      continue;
    }
    html += `<p>${formatInline(line)}</p>`;
  }
  if (inList) html += '</ul>';
  return html;
}

// -------------------- Data Persistence (API + localStorage / static seed fallback) --------------------
async function initData() {
  state.serverOnline = false;
  const isStaticHost = location.protocol === 'file:' || location.hostname.endsWith('github.io');

  if (!isStaticHost) {
    try {
      const health = await fetch('/api/health');
      if (health.ok) {
        state.serverOnline = true;
        const [logsRes, settingsRes] = await Promise.all([fetch('/api/logs'), fetch('/api/settings')]);
        if (logsRes.ok) state.logs = await logsRes.json();
        if (settingsRes.ok) {
          const s = await settingsRes.json();
          state.settings = { ...state.settings, ...s };
        }
        localStorage.setItem(STORAGE_LOGS_KEY, JSON.stringify(state.logs));
        localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(state.settings));
      }
    } catch {
      state.serverOnline = false;
    }
  }

  if (!state.serverOnline) {
    const savedLogs = localStorage.getItem(STORAGE_LOGS_KEY);
    const savedSettings = localStorage.getItem(STORAGE_SETTINGS_KEY);
    let parsed = [];
    try {
      if (savedLogs) parsed = JSON.parse(savedLogs);
    } catch {
      parsed = [];
    }
    if (Array.isArray(parsed) && parsed.length > 0) {
      state.logs = parsed;
    } else {
      try {
        const seedRes = await fetch('./data/worklogs.json');
        if (seedRes.ok) {
          state.logs = await seedRes.json();
          localStorage.setItem(STORAGE_LOGS_KEY, JSON.stringify(state.logs));
        }
      } catch {}
    }
    if (savedSettings) {
      try {
        state.settings = { ...state.settings, ...JSON.parse(savedSettings) };
      } catch {}
    }
  }

  const chip = document.getElementById('serverStatusChip');
  if (state.serverOnline) {
    chip.textContent = '로컬 서버 연결됨 (파일 자동저장)';
    chip.classList.add('online');
  } else {
    chip.textContent = '브라우저 오프라인 모드 (자동 저장)';
    chip.classList.remove('online');
  }
}

async function persistLog(logEntry) {
  const existingIdx = state.logs.findIndex((l) => l.id === logEntry.id);
  if (existingIdx >= 0) state.logs[existingIdx] = logEntry;
  else state.logs.unshift(logEntry);
  state.logs.sort((a, b) => b.date.localeCompare(a.date));
  localStorage.setItem(STORAGE_LOGS_KEY, JSON.stringify(state.logs));

  if (state.serverOnline) {
    const res = await fetch('/api/logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(logEntry)
    });
    if (!res.ok) throw new Error('서버 저장 실패');
    return await res.json();
  }
  return { ok: true, log: logEntry };
}

async function persistSettings(newSettings) {
  state.settings = newSettings;
  localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(newSettings));
  if (state.serverOnline) {
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newSettings)
    });
  }
}

// -------------------- Draft Management --------------------
function createEmptyDraft(date = todayStr()) {
  const u = state.settings.user;
  const sec = state.settings.security?.defaultLevel || 'L2_Internal';
  return {
    id: generateLogId(date, u.empId),
    date,
    author: u.name,
    empId: u.empId,
    department: u.department,
    team: u.team,
    securityLevel: sec,
    tasks: [
      { id: uid('t'), area: state.settings.workAreas[0], title: '', detail: '', reference: '' }
    ],
    issues: [],
    bestPractices: [],
    nextTodos: [
      { id: uid('td'), dueDate: addDays(date, 3), area: state.settings.workAreas[0], text: '', done: false }
    ],
    piiMaskedCount: 0
  };
}

function loadDraftIntoEditor(logObj) {
  state.draft = JSON.parse(JSON.stringify(logObj));
  if (!state.draft.tasks || state.draft.tasks.length === 0) {
    state.draft.tasks = [{ id: uid('t'), area: state.settings.workAreas[0], title: '', detail: '', reference: '' }];
  }
  renderEditor();
  renderRecentLogsList();
}

// -------------------- Header & Filter Selectors --------------------
function updateHeaderStatus() {
  const u = state.settings.user;
  document.getElementById('userProfileChip').textContent = `${u.name} ${u.role || '주무관'} · ${u.team}`;

  const modeLabels = {
    local_rule: '엔진: 오프라인 로컬',
    gemini: `엔진: Gemini (${state.settings.ai.geminiModel || 'flash'})`,
    internal_llm: '엔진: 내부 폐쇄망 LLM'
  };
  document.getElementById('aiModeChip').textContent = modeLabels[state.settings.ai.mode] || '엔진: 오프라인 로컬';

  const blockerCount = state.logs.reduce(
    (acc, log) => acc + (log.issues || []).filter((i) => i.isBlocker).length,
    0
  );
  const blockerChip = document.getElementById('blockerAlertChip');
  blockerChip.textContent = `Blocker ${blockerCount}건`;
  blockerChip.style.opacity = blockerCount > 0 ? '1' : '0.6';
}

function populateAreaSelects() {
  const areas = state.settings.workAreas;
  const opts = `<option value="ALL">전체 업무 영역</option>` + areas.map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('');
  ['reportAreaFilter', 'sopAreaFilter', 'timelineAreaFilter'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = opts;
  });
}

function areaOptionsHtml(selected) {
  return state.settings.workAreas
    .map((a) => `<option value="${escapeHtml(a)}" ${a === selected ? 'selected' : ''}>${escapeHtml(a)}</option>`)
    .join('');
}

// -------------------- TAB 1: Editor Rendering --------------------
function renderEditor() {
  const d = state.draft;
  d.id = generateLogId(d.date, d.empId);
  document.getElementById('currentLogIdDisplay').textContent = d.id;
  document.getElementById('logDate').value = d.date;
  document.getElementById('logAuthor').value = d.author || '';
  document.getElementById('logEmpId').value = d.empId || '';
  document.getElementById('logDepartment').value = d.department || '';
  document.getElementById('logTeam').value = d.team || '';
  document.getElementById('logSecurityLevel').value = d.securityLevel || 'L2_Internal';
  updateSecurityLevelHint();

  // 3. Tasks
  const tasksEl = document.getElementById('tasksContainer');
  tasksEl.innerHTML = d.tasks
    .map(
      (t, idx) => `
    <div class="row-item" data-task-idx="${idx}">
      <div class="row-item-top">
        <strong>처리 업무 #${idx + 1}</strong>
        ${d.tasks.length > 1 ? `<button class="btn btn-ghost btn-xs" data-remove-task="${idx}">삭제</button>` : ''}
      </div>
      <div class="row-item-grid">
        <div class="field">
          <label>업무 영역 / 정책</label>
          <select data-task-field="area" data-idx="${idx}">${areaOptionsHtml(t.area)}</select>
        </div>
        <div class="field">
          <label>업무명</label>
          <input type="text" data-task-field="title" data-idx="${idx}" value="${escapeHtml(t.title)}" placeholder="예: 2027년 지정기부 신규사업 사전적격성 검토" />
        </div>
      </div>
      <div class="field" style="margin-bottom:8px;">
        <label>처리 내용 및 근거</label>
        <textarea data-task-field="detail" data-idx="${idx}" placeholder="구체적 처리 결과, 적용 법령·기준, 의사결정 근거를 기록하세요.">${escapeHtml(t.detail)}</textarea>
      </div>
      <div class="field">
        <label>관련 문서·협조처 (출처 추적용)</label>
        <input type="text" data-task-field="reference" data-idx="${idx}" value="${escapeHtml(t.reference)}" placeholder="예: 자치행정과-4901, 법무담당관실 협조" />
      </div>
    </div>`
    )
    .join('');

  // 4. Issues
  const issuesEl = document.getElementById('issuesContainer');
  if (d.issues.length === 0) {
    issuesEl.innerHTML = `<div style="color:var(--text-soft);font-size:13px;padding:6px 0;">막힌 기준, 애매한 규정, 지연 사유가 있다면 우측 상단 <strong>[+ 쟁점·예외 추가]</strong>를 눌러 기록하세요.</div>`;
  } else {
    issuesEl.innerHTML = d.issues
      .map(
        (item, idx) => `
      <div class="row-item">
        <div class="row-item-top">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <select style="width:190px;padding:5px 8px;font-size:12.5px;" data-issue-field="area" data-idx="${idx}">${areaOptionsHtml(item.area)}</select>
            <div class="toggle-pill" role="group" aria-label="팩트 가정 구분">
              <button type="button" class="${item.tag !== '가정' ? 'active-fact' : ''}" data-issue-tag="팩트" data-idx="${idx}">팩트(근거확인)</button>
              <button type="button" class="${item.tag === '가정' ? 'active-assumption' : ''}" data-issue-tag="가정" data-idx="${idx}">가정(검토중)</button>
            </div>
            <label class="check-inline" style="color:var(--danger);">
              <input type="checkbox" data-issue-check="isBlocker" data-idx="${idx}" ${item.isBlocker ? 'checked' : ''} />
              지연/의사결정 필요 (Blocker)
            </label>
          </div>
          <button class="btn btn-ghost btn-xs" data-remove-issue="${idx}">삭제</button>
        </div>
        <div class="field" style="margin-bottom:8px;">
          <textarea data-issue-field="content" data-idx="${idx}" placeholder="어려웠던 점, 불명확한 규정, 반려 사유 등을 입력하세요.">${escapeHtml(item.content)}</textarea>
        </div>
        <div class="field">
          <input type="text" data-issue-field="resolutionNote" data-idx="${idx}" value="${escapeHtml(item.resolutionNote || '')}" placeholder="검토·조치 방향 또는 건의사항 (선택)" />
        </div>
      </div>`
      )
      .join('');
  }

  // 5. Best Practices
  const bestEl = document.getElementById('bestPracticesContainer');
  if (d.bestPractices.length === 0) {
    bestEl.innerHTML = `<div style="color:var(--text-soft);font-size:13px;padding:6px 0;">시간을 단축한 노하우나 반복할 모범사례가 있다면 <strong>[+ 노하우 추가]</strong>를 눌러 기록하세요.</div>`;
  } else {
    bestEl.innerHTML = d.bestPractices
      .map(
        (b, idx) => `
      <div class="row-item">
        <div class="row-item-top">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <select style="width:190px;padding:5px 8px;font-size:12.5px;" data-best-field="area" data-idx="${idx}">${areaOptionsHtml(b.area)}</select>
            <label class="check-inline" style="color:var(--purple);">
              <input type="checkbox" data-best-check="isSopCandidate" data-idx="${idx}" ${b.isSopCandidate ? 'checked' : ''} />
              연말 업무지침(SOP) 반영 후보
            </label>
          </div>
          <button class="btn btn-ghost btn-xs" data-remove-best="${idx}">삭제</button>
        </div>
        <textarea data-best-field="content" data-idx="${idx}" placeholder="업무 시간을 단축한 팁, 체크리스트 노하우, 표준 답변문 활용 사례 등을 기록하세요.">${escapeHtml(b.content)}</textarea>
      </div>`
      )
      .join('');
  }

  // 6. Next Todos
  const todosEl = document.getElementById('todosContainer');
  if (d.nextTodos.length === 0) {
    todosEl.innerHTML = `<div style="color:var(--text-soft);font-size:13px;padding:6px 0;">향후 일주일 이내 처리해야 할 예정 업무를 추가하세요.</div>`;
  } else {
    todosEl.innerHTML = d.nextTodos
      .map(
        (td, idx) => `
      <div class="row-item" style="padding:10px 12px;">
        <div style="display:grid;grid-template-columns:28px 145px 175px 1fr 48px;gap:8px;align-items:center;">
          <input type="checkbox" data-todo-check="done" data-idx="${idx}" ${td.done ? 'checked' : ''} title="완료 표시" />
          <input type="date" data-todo-field="dueDate" data-idx="${idx}" value="${escapeHtml(td.dueDate || '')}" />
          <select data-todo-field="area" data-idx="${idx}">${areaOptionsHtml(td.area)}</select>
          <input type="text" data-todo-field="text" data-idx="${idx}" value="${escapeHtml(td.text)}" placeholder="예정 업무 내용 (미완료 시 내일 일지로 자동 이월)" style="${td.done ? 'text-decoration:line-through;color:var(--text-soft);' : ''}" />
          <button class="btn btn-ghost btn-xs" data-remove-todo="${idx}">삭제</button>
        </div>
      </div>`
      )
      .join('');
  }

  refreshLiveGuardsAndProgress();
}

function updateSecurityLevelHint() {
  const code = state.draft.securityLevel || 'L2_Internal';
  const info = SECURITY_LEVELS[code] || SECURITY_LEVELS.L2_Internal;
  const badge = document.getElementById('securityPolicyHint');
  badge.className = `badge ${info.badgeClass}`;
  badge.textContent = info.shortLabel;
  document.getElementById('securityLevelDesc').textContent = `보안 정책: ${info.description}`;
}

function refreshLiveGuardsAndProgress() {
  const d = state.draft;
  // Progress meter (6 fields)
  let score = 0;
  if (d.date) score += 1;
  if (d.author && d.department) score += 1;
  if ((d.tasks || []).some((t) => t.title.trim() || t.detail.trim())) score += 2;
  if ((d.issues || []).some((i) => i.content.trim()) || (d.bestPractices || []).some((b) => b.content.trim())) score += 1;
  if ((d.nextTodos || []).some((td) => td.text.trim())) score += 1;
  const pct = Math.round((score / 6) * 100);
  document.getElementById('formProgressFill').style.width = `${pct}%`;
  document.getElementById('formProgressText').textContent = `${pct}%`;

  // Real-time PII scan
  const findings = scanWorkLogPii(d);
  const banner = document.getElementById('livePiiBanner');
  const txt = document.getElementById('livePiiText');
  const btn = document.getElementById('quickMaskBtn');
  if (findings.length > 0) {
    banner.className = 'pii-banner danger';
    const summary = findings.slice(0, 3).map((f) => `${f.type}(${f.match})`).join(', ');
    txt.textContent = `🚨 개인정보(PII) ${findings.length}건 실시간 감지됨: ${summary}${findings.length > 3 ? ' 외' : ''}`;
    btn.style.display = 'inline-flex';
  } else {
    banner.className = 'pii-banner safe';
    txt.textContent = `🛡️ 실시간 PII 보안 감시 중: 개인정보 미감지${d.piiMaskedCount ? ` (누적 마스킹 ${d.piiMaskedCount}건 완료)` : ''}`;
    btn.style.display = 'none';
  }
}

// -------------------- Carry-Over Sidebar & Archive List --------------------
function renderCarryoverSidebar() {
  const currentId = state.draft?.id;
  const openItems = [];

  for (const log of state.logs) {
    if (log.id === currentId) continue;
    (log.nextTodos || []).forEach((td, idx) => {
      if (!td.done && td.text && td.text.trim()) {
        openItems.push({ ...td, sourceLogId: log.id, sourceDate: log.date, todoIdx: idx });
      }
    });
  }

  openItems.sort((a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999'));
  document.getElementById('carryoverCountBadge').textContent = `${openItems.length}건`;

  const container = document.getElementById('carryoverList');
  if (openItems.length === 0) {
    container.innerHTML = `<div style="font-size:12.5px;color:var(--text-soft);text-align:center;padding:14px 0;">이월할 미완료 예정 업무가 없습니다 🎉</div>`;
    return;
  }

  container.innerHTML = openItems
    .map(
      (item) => `
    <div class="carryover-item">
      <div class="carryover-meta">
        <span><strong>${escapeHtml(item.area)}</strong></span>
        <span>마감 ${escapeHtml(item.dueDate || '-')} · ${escapeHtml(item.sourceDate)} 작성</span>
      </div>
      <div class="carryover-text">${escapeHtml(item.text)}</div>
      <div class="btn-group">
        <button class="btn btn-primary btn-xs" data-import-carryover="${escapeHtml(item.sourceLogId)}::${item.todoIdx}">→ 오늘 업무로 가져오기</button>
        <button class="btn btn-xs" data-complete-carryover="${escapeHtml(item.sourceLogId)}::${item.todoIdx}">완료 처리</button>
      </div>
    </div>`
    )
    .join('');
}

function renderRecentLogsList() {
  const container = document.getElementById('recentLogsList');
  if (state.logs.length === 0) {
    container.innerHTML = `<div style="font-size:12.5px;color:var(--text-soft);text-align:center;padding:16px 0;">아직 저장된 일지가 없습니다.</div>`;
    return;
  }

  container.innerHTML = state.logs
    .map((log) => {
      const sec = SECURITY_LEVELS[log.securityLevel] || SECURITY_LEVELS.L2_Internal;
      const blockers = (log.issues || []).filter((i) => i.isBlocker).length;
      const activeClass = state.draft && state.draft.id === log.id ? 'active' : '';
      const firstTitle = (log.tasks && log.tasks[0]?.title) || '(제목 없음)';
      return `
      <div class="log-list-item ${activeClass}" data-open-log="${escapeHtml(log.id)}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
          <strong>${escapeHtml(log.date)}</strong>
          <div style="display:flex;gap:4px;">
            <span class="badge ${sec.badgeClass}">${sec.shortLabel}</span>
            ${blockers > 0 ? `<span class="badge badge-blocker">Blocker ${blockers}</span>` : ''}
          </div>
        </div>
        <div style="font-size:12.5px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
          ${escapeHtml(firstTitle)} ${(log.tasks?.length || 0) > 1 ? `외 ${log.tasks.length - 1}건` : ''}
        </div>
        <div style="font-size:11px;color:var(--text-soft);margin-top:3px;font-family:Consolas,monospace;">${escapeHtml(log.id)}</div>
      </div>`;
    })
    .join('');
}

// -------------------- Save Flow with PII Interception --------------------
async function executeSave(logToSave) {
  // Remove completely blank rows before saving
  const cleaned = JSON.parse(JSON.stringify(logToSave));
  cleaned.id = generateLogId(cleaned.date, cleaned.empId);
  cleaned.tasks = (cleaned.tasks || []).filter((t) => t.title.trim() || t.detail.trim());
  cleaned.issues = (cleaned.issues || []).filter((i) => i.content.trim());
  cleaned.bestPractices = (cleaned.bestPractices || []).filter((b) => b.content.trim());
  cleaned.nextTodos = (cleaned.nextTodos || []).filter((td) => td.text.trim());

  if (cleaned.tasks.length === 0) {
    showToast('최소 1건 이상의 처리한 업무(3번 항목)를 입력해 주세요.', 'warning');
    return;
  }

  try {
    await persistLog(cleaned);
    state.draft = JSON.parse(JSON.stringify(cleaned));
    renderEditor();
    renderCarryoverSidebar();
    renderRecentLogsList();
    renderKnowledgeDashboard();
    updateHeaderStatus();
    showToast(`일지 저장 완료! (${cleaned.id} · STD-MOIS-AIOS-001 규격 변환됨)`, 'success');
  } catch (err) {
    showToast(`저장 오류: ${err.message}`, 'error');
  }
}

function handleSaveButtonClick() {
  const findings = scanWorkLogPii(state.draft);
  if (findings.length > 0) {
    const listEl = document.getElementById('piiModalFindings');
    listEl.innerHTML = findings
      .map(
        (f) => `<div style="padding:6px 0;border-bottom:1px solid #fee2e2;font-size:13px;">
          <span class="badge badge-blocker">${escapeHtml(f.type)}</span>
          <strong>${escapeHtml(f.field)}</strong>: <code>${escapeHtml(f.match)}</code>
        </div>`
      )
      .join('');
    openModal('piiModal');
    return;
  }
  executeSave(state.draft);
}

// -------------------- TAB 2: Weekly/Monthly Report --------------------
function setReportDatePreset(mode) {
  const dates = state.logs.map((l) => l.date).sort();
  const latest = dates[dates.length - 1] || todayStr();
  if (mode === 'week') {
    document.getElementById('reportStartDate').value = addDays(latest, -6);
    document.getElementById('reportEndDate').value = latest;
  } else if (mode === 'month') {
    document.getElementById('reportStartDate').value = `${latest.slice(0, 7)}-01`;
    document.getElementById('reportEndDate').value = latest;
  } else {
    document.getElementById('reportStartDate').value = dates[0] || addDays(latest, -30);
    document.getElementById('reportEndDate').value = latest;
  }
}

async function handleGenerateReport() {
  const startDate = document.getElementById('reportStartDate').value;
  const endDate = document.getElementById('reportEndDate').value;
  const reportType = document.getElementById('reportType').value;
  const areaFilter = document.getElementById('reportAreaFilter').value;

  const btn = document.getElementById('generateReportBtn');
  btn.disabled = true;
  btn.textContent = '보고서 생성 중...';

  try {
    const res = await generateWeeklyReport(state.logs, { startDate, endDate, reportType, areaFilter }, state.settings);
    if (!res.ok) {
      showToast(res.error, res.blocked ? 'error' : 'warning');
      return;
    }
    state.lastReportMd = res.markdown;
    document.getElementById('reportPreview').innerHTML = renderMarkdownHtml(res.markdown);
    document.getElementById('reportMetaInfo').textContent = `생성 엔진: ${res.engine} · 반영 일지 ${res.meta.count}건`;
    ['copyReportBtn', 'downloadReportMdBtn', 'downloadReportDocxBtn', 'printReportPdfBtn'].forEach(
      (id) => (document.getElementById(id).disabled = false)
    );
    showToast(`${reportType} 업무보고서가 자동 생성되었습니다.`, 'success');
  } finally {
    btn.disabled = false;
    btn.textContent = '⚡ 원클릭 보고서 자동 생성';
  }
}

// -------------------- TAB 3: Policy Brief & Red Team --------------------
const SAMPLE_POLICY_TEXT = `2027년 고향사랑 지정기부 신규사업 심사 및 운영 기준 개편안

1. 추진 배경 및 현장 문제
최근 지자체별 지정기부 사업이 확대되고 있으나, 시설비 비중이 과도한 사업이 사전 검토 없이 기금운용심의회에 상정되어 반복 반려되는 문제가 발생하고 있습니다. 또한 연말정산 집중 기간에 기부금 영수증 발급 오류 및 영세 답례품 업체의 전자세금계산서 기한 도과로 민원과 가산세 부담이 증가하고 있습니다.

2. 적용 대상 및 기대 효과
본 기준은 자치행정과 및 12개 읍면동 사업 담당자, 관내 답례품 공급업체 18개소에 적용됩니다. 표준 사전 필터링을 통해 심의회 반려율을 80% 이상 감소시키고, 정산 검수 소요 시간을 기존 대비 70% 단축할 것으로 기대됩니다.

3. 주요 실행 방식
- 고향사랑기부금법 제11조 및 시행령 제8조에 따라 시설비 비중이 50%를 초과하는 사업은 반드시 기금운용심의회 사전 의결을 거친다.
- 타 국비보조사업과 중복 수혜 여부를 사전적격성 체크리스트 1순위로 검증한다.
- 답례품 공급업체 정산은 분기말 5영업일 전 사전 알림 문자를 발송하고 e호조 대조 템플릿으로 일괄 검수한다.
- 담당자 문의: 자치행정과 김민수 주무관 (010-5542-8819, minsu.kim@korea.kr)

4. 추진 일정
2027년 1월 15일까지 전 읍면동 및 공급업체 대상 협약서 개정안 안내를 완료하고 즉시 시행한다.`;

async function handleGenerateBrief() {
  const title = document.getElementById('policyTitle').value.trim() || '정책·공문 1페이지 요약';
  const rawText = document.getElementById('policyRawText').value;
  const securityLevel = document.getElementById('policySecLevel').value;

  const res = await generatePolicyBrief(rawText, { title, securityLevel }, state.settings);
  if (!res.ok) {
    showToast(res.error, res.blocked ? 'error' : 'warning');
    return;
  }
  state.lastBriefMd = res.markdown;
  state.lastBriefTitle = `정책브리프_${title}`;
  document.getElementById('briefOutputTitle').textContent = '✨ 1페이지 정책 공유 브리프';
  document.getElementById('briefMetaInfo').textContent = `엔진: ${res.engine} · PII 자동 마스킹 ${res.piiMasked || 0}건`;
  document.getElementById('briefPreview').innerHTML = renderMarkdownHtml(res.markdown);
  ['downloadBriefMdBtn', 'downloadBriefDocxBtn', 'printBriefPdfBtn'].forEach(
    (id) => (document.getElementById(id).disabled = false)
  );
  showToast(`1페이지 브리프 생성 완료 (PII ${res.piiMasked || 0}건 자동 보호)`, 'success');
}

async function handleRunRedTeam(customTitle, customText, customSec) {
  const title = customTitle || document.getElementById('policyTitle').value.trim() || '정책·지침 초안';
  const rawText = customText || document.getElementById('policyRawText').value;
  const securityLevel = customSec || document.getElementById('policySecLevel').value;

  const res = await runRedTeamAudit(rawText, { title, securityLevel }, state.settings);
  if (!res.ok) {
    showToast(res.error, res.blocked ? 'error' : 'warning');
    return;
  }
  state.lastBriefMd = res.markdown;
  state.lastBriefTitle = `레드팀진단_${title}`;
  document.getElementById('briefOutputTitle').textContent = '🛡️ 레드팀(Red Team) 리스크 사전 진단';
  document.getElementById('briefMetaInfo').textContent = `엔진: ${res.engine} · 감사관·현장 주무관·국민 3개 관점 진단`;
  document.getElementById('briefPreview').innerHTML = renderMarkdownHtml(res.markdown);
  ['downloadBriefMdBtn', 'downloadBriefDocxBtn', 'printBriefPdfBtn'].forEach(
    (id) => (document.getElementById(id).disabled = false)
  );
  showToast('레드팀 사전 리스크 진단이 완료되었습니다.', 'success');
}

// -------------------- TAB 4: SOP & Handover Builder --------------------
async function handleGenerateSop() {
  const mode = document.getElementById('sopOutputMode').value;
  const period = document.getElementById('sopPeriodFilter').value;
  const area = document.getElementById('sopAreaFilter').value;

  const res = await generateSopOrHandover(state.logs, { mode, period, area }, state.settings);
  if (!res.ok) {
    showToast(res.error, res.blocked ? 'error' : 'warning');
    return;
  }

  state.lastSopMd = res.markdown;
  const areaSlug = area === 'ALL' ? '전체영역' : area;
  state.lastSopTitle = mode === 'handover' ? `인수인계패키지_${areaSlug}` : `표준업무지침_SOP_v1_${areaSlug}`;
  document.getElementById('sopPreview').innerHTML = renderMarkdownHtml(res.markdown);
  document.getElementById('sopMetaInfo').textContent =
    `${res.engine} · 분석 일지 ${res.meta.logsCount}건 · 검토 필요([가정]) ${res.meta.assumptionCount}건`;

  ['downloadSopMdBtn', 'downloadSopDocxBtn', 'printSopPdfBtn', 'auditSopWithRedTeamBtn'].forEach(
    (id) => (document.getElementById(id).disabled = false)
  );
  showToast(mode === 'handover' ? '원클릭 인수인계 패키지가 생성되었습니다.' : '표준 업무지침(SOP v1.0) 초안이 편찬되었습니다.', 'success');
}

// -------------------- TAB 5: Knowledge Hub, RAG Q&A, Dashboard, Timeline --------------------
function renderKnowledgeDashboard() {
  const totalLogs = state.logs.length;
  const totalTasks = state.logs.reduce((s, l) => s + (l.tasks?.length || 0), 0);
  const blockers = [];
  let sopCandidates = 0;
  let piiMaskedTotal = 0;

  state.logs.forEach((log) => {
    piiMaskedTotal += Number(log.piiMaskedCount || 0);
    (log.issues || []).forEach((i) => {
      if (i.isBlocker) blockers.push({ ...i, log });
    });
    (log.bestPractices || []).forEach((b) => {
      if (b.isSopCandidate) sopCandidates++;
    });
  });

  document.getElementById('teamKpiGrid').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">누적 표준 업무일지</div>
      <div class="kpi-value">${totalLogs}건</div>
      <div class="kpi-sub">총 처리 업무 ${totalTasks}건 자동 구조화</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">의사결정 필요 (Blocker)</div>
      <div class="kpi-value" style="color:${blockers.length ? 'var(--danger)' : 'var(--success)'};">${blockers.length}건</div>
      <div class="kpi-sub">팀장 검토 대기 쟁점</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">업무지침(SOP) 반영 후보</div>
      <div class="kpi-value" style="color:var(--purple);">${sopCandidates}건</div>
      <div class="kpi-sub">현장 노하우 자산화 축적</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">PII 유출 차단 (마스킹)</div>
      <div class="kpi-value" style="color:var(--success);">${piiMaskedTotal}건</div>
      <div class="kpi-sub">보안 사고 0건 유지 중</div>
    </div>`;

  document.getElementById('blockerPanelCount').textContent = `${blockers.length}건`;
  const blockerBox = document.getElementById('blockerDashboardList');
  if (blockers.length === 0) {
    blockerBox.innerHTML = `<div style="color:var(--text-soft);font-size:13px;">현재 의사결정이 필요한 Blocker 이슈가 없습니다.</div>`;
  } else {
    blockerBox.innerHTML = blockers
      .map(
        (b) => `
      <div class="row-item" style="background:#fff5f5;border-color:#fecaca;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;flex-wrap:wrap;gap:6px;">
          <div>
            <span class="badge badge-blocker">BLOCKER</span>
            <span class="badge ${b.tag === '가정' ? 'badge-assumption' : 'badge-fact'}">${b.tag === '가정' ? '가정(검토중)' : '팩트(근거확인)'}</span>
            <strong>${escapeHtml(b.area)}</strong>
          </div>
          <span class="cite-pill">${escapeHtml(b.log.date)} · ${escapeHtml(b.log.author)}</span>
        </div>
        <div style="font-size:13.5px;margin-bottom:4px;">${escapeHtml(b.content)}</div>
        ${b.resolutionNote ? `<div style="font-size:12.5px;color:var(--danger);">→ 건의/조치: ${escapeHtml(b.resolutionNote)}</div>` : ''}
      </div>`
      )
      .join('');
  }

  renderTimeline();
}

function renderTimeline() {
  const area = document.getElementById('timelineAreaFilter')?.value || 'ALL';
  const container = document.getElementById('timelineContainer');
  const events = [];

  for (const log of state.logs) {
    (log.tasks || []).forEach((t) => {
      if (area === 'ALL' || t.area === area) {
        events.push({ date: log.date, logId: log.id, area: t.area, kind: '업무처리', title: t.title, body: t.detail, ref: t.reference });
      }
    });
    (log.issues || []).forEach((i) => {
      if (area === 'ALL' || i.area === area) {
        events.push({ date: log.date, logId: log.id, area: i.area, kind: i.isBlocker ? 'Blocker 쟁점' : '예외/쟁점', title: `${i.tag === '가정' ? '[가정(검토중)] ' : ''}${i.area} 쟁점`, body: i.content, ref: i.resolutionNote });
      }
    });
  }

  events.sort((a, b) => b.date.localeCompare(a.date));
  if (events.length === 0) {
    container.innerHTML = `<div style="color:var(--text-soft);font-size:13px;">해당 영역의 기록이 없습니다.</div>`;
    return;
  }

  container.innerHTML = events
    .map(
      (ev) => `
    <div class="timeline-item">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:3px;">
        <strong>${escapeHtml(ev.date)}</strong>
        <span class="badge ${ev.kind.includes('Blocker') ? 'badge-blocker' : 'badge-sec-l2'}">${escapeHtml(ev.kind)}</span>
        <span style="font-size:12px;color:var(--text-soft);">${escapeHtml(ev.area)}</span>
        <span class="cite-pill">${escapeHtml(ev.logId)}</span>
      </div>
      <div style="font-weight:700;font-size:13.5px;">${escapeHtml(ev.title)}</div>
      <div style="font-size:13px;color:var(--text-muted);">${escapeHtml(ev.body)}</div>
      ${ev.ref ? `<div style="font-size:12px;color:var(--text-soft);margin-top:2px;">근거/참고: ${escapeHtml(ev.ref)}</div>` : ''}
    </div>`
    )
    .join('');
}

async function handleRagSearch(customQ) {
  const input = document.getElementById('ragQuestionInput');
  const q = customQ !== undefined ? customQ : input.value;
  if (customQ !== undefined) input.value = customQ;
  const res = await queryKnowledgeBase(q, state.logs, state.settings);
  if (!res.ok) {
    showToast(res.error, 'warning');
    return;
  }
  document.getElementById('ragAnswerBox').innerHTML = renderMarkdownHtml(res.answerMarkdown);
}

// -------------------- Settings Modal --------------------
function openSettingsModal() {
  document.getElementById('setUserName').value = state.settings.user.name || '';
  document.getElementById('setEmpId').value = state.settings.user.empId || '';
  document.getElementById('setDepartment').value = state.settings.user.department || '';
  document.getElementById('setTeam').value = state.settings.user.team || '';
  document.getElementById('setAiMode').value = state.settings.ai.mode || 'local_rule';
  document.getElementById('setGeminiModel').value = state.settings.ai.geminiModel || 'gemini-2.5-flash';
  document.getElementById('setGeminiKey').value = state.settings.ai.geminiApiKey || '';
  document.getElementById('setInternalEndpoint').value = state.settings.ai.internalEndpoint || '';
  openModal('settingsModal');
}

// -------------------- Event Listeners --------------------
function switchTab(tabName) {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `tab-${tabName}`);
  });
}

function bindEvents() {
  // Navigation tabs
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('blockerAlertChip').addEventListener('click', () => switchTab('knowledge'));

  // Modal close buttons
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });

  // Top-level form inputs
  ['logDate', 'logAuthor', 'logEmpId', 'logDepartment', 'logTeam', 'logSecurityLevel'].forEach((id) => {
    document.getElementById(id).addEventListener('input', () => {
      state.draft.date = document.getElementById('logDate').value;
      state.draft.author = document.getElementById('logAuthor').value;
      state.draft.empId = document.getElementById('logEmpId').value;
      state.draft.department = document.getElementById('logDepartment').value;
      state.draft.team = document.getElementById('logTeam').value;
      state.draft.securityLevel = document.getElementById('logSecurityLevel').value;
      state.draft.id = generateLogId(state.draft.date, state.draft.empId);
      document.getElementById('currentLogIdDisplay').textContent = state.draft.id;
      updateSecurityLevelHint();
      refreshLiveGuardsAndProgress();
    });
  });

  // Add row buttons
  document.getElementById('addTaskRowBtn').addEventListener('click', () => {
    state.draft.tasks.push({ id: uid('t'), area: state.settings.workAreas[0], title: '', detail: '', reference: '' });
    renderEditor();
  });
  document.getElementById('addIssueRowBtn').addEventListener('click', () => {
    state.draft.issues.push({ id: uid('i'), area: state.settings.workAreas[0], content: '', tag: '팩트', isBlocker: false, resolutionNote: '' });
    renderEditor();
  });
  document.getElementById('addBestRowBtn').addEventListener('click', () => {
    state.draft.bestPractices.push({ id: uid('b'), area: state.settings.workAreas[0], content: '', isSopCandidate: true });
    renderEditor();
  });
  document.getElementById('addTodoRowBtn').addEventListener('click', () => {
    state.draft.nextTodos.push({ id: uid('td'), dueDate: addDays(state.draft.date, 3), area: state.settings.workAreas[0], text: '', done: false });
    renderEditor();
  });

  // Delegated editor events
  const dailyTab = document.getElementById('tab-daily');
  dailyTab.addEventListener('input', (e) => {
    const t = e.target;
    const idx = Number(t.dataset.idx);
    if (t.dataset.taskField) state.draft.tasks[idx][t.dataset.taskField] = t.value;
    else if (t.dataset.issueField) state.draft.issues[idx][t.dataset.issueField] = t.value;
    else if (t.dataset.bestField) state.draft.bestPractices[idx][t.dataset.bestField] = t.value;
    else if (t.dataset.todoField) state.draft.nextTodos[idx][t.dataset.todoField] = t.value;
    else return;
    refreshLiveGuardsAndProgress();
  });

  dailyTab.addEventListener('change', (e) => {
    const t = e.target;
    const idx = Number(t.dataset.idx);
    if (t.dataset.issueCheck) state.draft.issues[idx][t.dataset.issueCheck] = t.checked;
    else if (t.dataset.bestCheck) state.draft.bestPractices[idx][t.dataset.bestCheck] = t.checked;
    else if (t.dataset.todoCheck) {
      state.draft.nextTodos[idx][t.dataset.todoCheck] = t.checked;
      renderEditor();
    }
  });

  dailyTab.addEventListener('click', async (e) => {
    const btn = e.target.closest('button, [data-open-log]');
    if (!btn) return;

    if (btn.dataset.removeTask !== undefined) {
      state.draft.tasks.splice(Number(btn.dataset.removeTask), 1);
      renderEditor();
    } else if (btn.dataset.removeIssue !== undefined) {
      state.draft.issues.splice(Number(btn.dataset.removeIssue), 1);
      renderEditor();
    } else if (btn.dataset.removeBest !== undefined) {
      state.draft.bestPractices.splice(Number(btn.dataset.removeBest), 1);
      renderEditor();
    } else if (btn.dataset.removeTodo !== undefined) {
      state.draft.nextTodos.splice(Number(btn.dataset.removeTodo), 1);
      renderEditor();
    } else if (btn.dataset.issueTag) {
      state.draft.issues[Number(btn.dataset.idx)].tag = btn.dataset.issueTag;
      renderEditor();
    } else if (btn.dataset.openLog) {
      const found = state.logs.find((l) => l.id === btn.dataset.openLog);
      if (found) loadDraftIntoEditor(found);
    } else if (btn.dataset.importCarryover) {
      const [srcId, tdIdxStr] = btn.dataset.importCarryover.split('::');
      const srcLog = state.logs.find((l) => l.id === srcId);
      const td = srcLog?.nextTodos?.[Number(tdIdxStr)];
      if (td) {
        // Fill first empty task slot or push new
        const emptySlot = state.draft.tasks.find((t) => !t.title.trim() && !t.detail.trim());
        if (emptySlot) {
          emptySlot.area = td.area;
          emptySlot.title = td.text;
          emptySlot.reference = `이월 업무 (원본: ${srcLog.date} 일지 ${srcLog.id})`;
        } else {
          state.draft.tasks.push({
            id: uid('t'),
            area: td.area,
            title: td.text,
            detail: '',
            reference: `이월 업무 (원본: ${srcLog.date} 일지 ${srcLog.id})`
          });
        }
        td.done = true;
        await persistLog(srcLog);
        renderEditor();
        renderCarryoverSidebar();
        showToast('미완료 할 일을 오늘 처리 업무(3번)로 가져왔습니다!', 'success');
      }
    } else if (btn.dataset.completeCarryover) {
      const [srcId, tdIdxStr] = btn.dataset.completeCarryover.split('::');
      const srcLog = state.logs.find((l) => l.id === srcId);
      if (srcLog?.nextTodos?.[Number(tdIdxStr)]) {
        srcLog.nextTodos[Number(tdIdxStr)].done = true;
        await persistLog(srcLog);
        renderCarryoverSidebar();
        showToast('이월 항목을 완료 처리했습니다.', 'success');
      }
    }
  });

  // New today log
  document.getElementById('newTodayLogBtn').addEventListener('click', () => {
    const today = todayStr();
    const existing = state.logs.find((l) => l.date === today && l.empId === state.settings.user.empId);
    loadDraftIntoEditor(existing || createEmptyDraft(today));
    showToast(existing ? '오늘 작성된 일지를 불러왔습니다.' : '오늘 날짜의 새 일지 폼을 열었습니다.');
  });

  // Quick mask & Save
  document.getElementById('quickMaskBtn').addEventListener('click', () => {
    const { log, maskedCount } = maskWorkLogPii(state.draft);
    state.draft = log;
    renderEditor();
    showToast(`개인정보 ${maskedCount}건을 [MASKED_PII]로 안전하게 치환했습니다.`, 'success');
  });

  document.getElementById('saveLogBtn').addEventListener('click', handleSaveButtonClick);
  document.getElementById('piiMaskAndSaveBtn').addEventListener('click', () => {
    const { log, maskedCount } = maskWorkLogPii(state.draft);
    state.draft = log;
    closeModal('piiModal');
    showToast(`개인정보 ${maskedCount}건 자동 마스킹 완료`, 'success');
    executeSave(state.draft);
  });

  // Preview & Single Export
  document.getElementById('previewSpecBtn').addEventListener('click', () => {
    document.getElementById('specPreviewCode').textContent = formatLogToStandardMarkdown(state.draft);
    openModal('specModal');
  });
  document.getElementById('copySpecBtn').addEventListener('click', async () => {
    await navigator.clipboard.writeText(document.getElementById('specPreviewCode').textContent);
    showToast('STD-MOIS-AIOS-001 마크다운이 복사되었습니다.', 'success');
  });
  document.getElementById('exportSingleMdBtn').addEventListener('click', () => {
    const md = formatLogToStandardMarkdown(state.draft);
    downloadMarkdown(md, `${state.draft.id}.md`);
  });
  document.getElementById('exportSingleDocxBtn').addEventListener('click', () => {
    const md = formatLogToStandardMarkdown(state.draft);
    downloadDocx(md, `${state.draft.id}.docx`);
  });

  // Tab 2: Reports
  document.getElementById('presetThisWeekBtn').addEventListener('click', () => setReportDatePreset('week'));
  document.getElementById('presetThisMonthBtn').addEventListener('click', () => setReportDatePreset('month'));
  document.getElementById('presetAllDatesBtn').addEventListener('click', () => setReportDatePreset('all'));
  document.getElementById('generateReportBtn').addEventListener('click', handleGenerateReport);
  document.getElementById('copyReportBtn').addEventListener('click', async () => {
    await navigator.clipboard.writeText(state.lastReportMd);
    showToast('보고서 본문을 클립보드에 복사했습니다.', 'success');
  });
  document.getElementById('downloadReportMdBtn').addEventListener('click', () => {
    downloadMarkdown(state.lastReportMd, `업무보고서_${todayStr()}.md`);
  });
  document.getElementById('downloadReportDocxBtn').addEventListener('click', () => {
    downloadDocx(state.lastReportMd, `업무보고서_${todayStr()}.docx`);
  });
  document.getElementById('printReportPdfBtn').addEventListener('click', () => {
    printMarkdownAsPdf('업무보고서', renderMarkdownHtml(state.lastReportMd));
  });

  // Tab 3: Policy Brief & Red Team
  document.getElementById('loadSamplePolicyBtn').addEventListener('click', () => {
    document.getElementById('policyTitle').value = '2027년 고향사랑 지정기부 사업 심사·운영 기준 개편안';
    document.getElementById('policyRawText').value = SAMPLE_POLICY_TEXT;
    showToast('예시 정책문(개인정보 포함 테스트용)을 불러왔습니다.');
  });
  document.getElementById('policyFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    document.getElementById('policyTitle').value = file.name.replace(/\.[^.]+$/, '');
    document.getElementById('policyRawText').value = text;
    showToast(`파일(${file.name})을 불러왔습니다.`);
  });
  document.getElementById('generateBriefBtn').addEventListener('click', handleGenerateBrief);
  document.getElementById('runRedTeamBtn').addEventListener('click', () => handleRunRedTeam());
  document.getElementById('downloadBriefMdBtn').addEventListener('click', () => downloadMarkdown(state.lastBriefMd, `${state.lastBriefTitle}.md`));
  document.getElementById('downloadBriefDocxBtn').addEventListener('click', () => downloadDocx(state.lastBriefMd, `${state.lastBriefTitle}.docx`));
  document.getElementById('printBriefPdfBtn').addEventListener('click', () => printMarkdownAsPdf(state.lastBriefTitle, renderMarkdownHtml(state.lastBriefMd)));

  // Tab 4: SOP & Handover
  document.getElementById('generateSopBtn').addEventListener('click', handleGenerateSop);
  document.getElementById('auditSopWithRedTeamBtn').addEventListener('click', () => {
    if (!state.lastSopMd) return;
    document.getElementById('policyTitle').value = state.lastSopTitle;
    document.getElementById('policyRawText').value = state.lastSopMd;
    switchTab('brief');
    handleRunRedTeam(state.lastSopTitle, state.lastSopMd, 'L2_Internal');
  });
  document.getElementById('downloadSopMdBtn').addEventListener('click', () => downloadMarkdown(state.lastSopMd, `${state.lastSopTitle}.md`));
  document.getElementById('downloadSopDocxBtn').addEventListener('click', () => downloadDocx(state.lastSopMd, `${state.lastSopTitle}.docx`));
  document.getElementById('printSopPdfBtn').addEventListener('click', () => printMarkdownAsPdf(state.lastSopTitle, renderMarkdownHtml(state.lastSopMd)));

  // Tab 5: Knowledge RAG & Timeline
  document.getElementById('ragSearchBtn').addEventListener('click', () => handleRagSearch());
  document.getElementById('ragQuestionInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleRagSearch();
  });
  document.querySelectorAll('.rag-sample-q').forEach((btn) => {
    btn.addEventListener('click', () => handleRagSearch(btn.textContent));
  });
  document.getElementById('timelineAreaFilter').addEventListener('change', renderTimeline);

  // Settings & Import/Export
  document.getElementById('openSettingsBtn').addEventListener('click', openSettingsModal);
  document.getElementById('saveSettingsBtn').addEventListener('click', async () => {
    const updated = {
      ...state.settings,
      user: {
        ...state.settings.user,
        name: document.getElementById('setUserName').value.trim() || '김민수',
        empId: document.getElementById('setEmpId').value.trim() || 'EMP104',
        department: document.getElementById('setDepartment').value.trim() || '자치행정과',
        team: document.getElementById('setTeam').value.trim() || '주민참여지원팀'
      },
      ai: {
        ...state.settings.ai,
        mode: document.getElementById('setAiMode').value,
        geminiModel: document.getElementById('setGeminiModel').value.trim() || 'gemini-2.5-flash',
        geminiApiKey: document.getElementById('setGeminiKey').value.trim(),
        internalEndpoint: document.getElementById('setInternalEndpoint').value.trim()
      }
    };
    await persistSettings(updated);
    updateHeaderStatus();
    closeModal('settingsModal');
    showToast('설정이 저장되었습니다.', 'success');
  });

  document.getElementById('importMdFilesInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    const parsedLogs = [];
    for (const file of files) {
      const content = await file.text();
      parsedLogs.push(parseMarkdownToWorkLog(content, state.settings.user));
    }
    if (state.serverOnline) {
      await fetch('/api/logs/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsedLogs)
      });
      const refreshed = await fetch('/api/logs');
      state.logs = await refreshed.json();
    } else {
      const map = new Map(state.logs.map((l) => [l.id, l]));
      parsedLogs.forEach((l) => map.set(l.id, l));
      state.logs = Array.from(map.values()).sort((a, b) => b.date.localeCompare(a.date));
      localStorage.setItem(STORAGE_LOGS_KEY, JSON.stringify(state.logs));
    }
    renderRecentLogsList();
    renderCarryoverSidebar();
    renderKnowledgeDashboard();
    updateHeaderStatus();
    showToast(`마크다운 일지 ${parsedLogs.length}건을 성공적으로 가져왔습니다!`, 'success');
    e.target.value = '';
  });

  document.getElementById('exportAllJsonBtn').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state.logs, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `worklogs_backup_${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById('exportAllMdBundleBtn').addEventListener('click', () => {
    const bundle = state.logs.map((l) => formatLogToStandardMarkdown(l)).join('\n\n========================================\n\n');
    downloadMarkdown(bundle, `worklogs_all_${todayStr()}.md`);
  });
}

// -------------------- Bootstrap --------------------
async function bootstrap() {
  await initData();
  populateAreaSelects();
  updateHeaderStatus();
  bindEvents();

  const today = todayStr();
  const existingToday = state.logs.find((l) => l.date === today && l.empId === state.settings.user.empId);
  state.draft = existingToday ? JSON.parse(JSON.stringify(existingToday)) : createEmptyDraft(today);

  renderEditor();
  renderCarryoverSidebar();
  renderRecentLogsList();
  setReportDatePreset('all');
  renderKnowledgeDashboard();
}

bootstrap();
