// TRPGバフ管理ツール（ブラウザ側）
// BackEnd更新系API（TRPG_API_DESIGN v0.1）へ WebApp の中継 /Trpg/Api/* 経由でアクセスする。
// 戦闘状態は GET /Trpg/Api/battles/{id} のポーリングで同期する。
// 取得できない間は切断表示のまま更新できず、接続が回復すれば自動で再開する。
// 戦闘IDは設定値の表示のみ、revisionは保存値のみ使う。
(function () {
    "use strict";

    const $ = (id) => document.getElementById(id);
    const app = $("buffApp");
    const state = {
        connected: false,
        revision: null,
        characters: [], // {id, name, groupId}
        groups: [],     // {id, name, status}
        effects: [],
        fieldEffects: [],
        round: null
    };
    const STATUS_LABEL = { 0: "未行動", 1: "行動中", 2: "行動済" };
    const STATUS_CLASS = { 0: "bg-secondary", 1: "bg-success", 2: "bg-dark" };

    const BATTLE_ID = parseInt(app.dataset.battleId, 10) || 1; // 設定 Trpg:BattleId（表示のみ、編集不可）

    function pick(obj, ...names) {
        for (const n of names) {
            if (obj && obj[n] !== undefined && obj[n] !== null) return obj[n];
        }
        return null;
    }
    function esc(s) {
        return String(s ?? "").replace(/[&<>"']/g, (c) =>
            ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    function charName(id) {
        const c = state.characters.find((x) => x.id === id);
        return c ? c.name : `#${id}`;
    }
    function turnsLabel(t) { return t === null || t === undefined ? "永続" : `${t}ターン`; }

    // メッセージ（失敗時の赤表示など）は5秒後にふわっと消える。
    // 切断状態はヘッダーのバッジで常時表示するので、ここは一時的な通知だけを扱う。
    const MESSAGE_SHOW_MS = 5000;
    const MESSAGE_FADE_MS = 600;
    let messageTimer = null;
    let messageFadeTimer = null;
    function cancelMessageTimers() {
        if (messageTimer !== null) { clearTimeout(messageTimer); messageTimer = null; }
        if (messageFadeTimer !== null) { clearTimeout(messageFadeTimer); messageFadeTimer = null; }
    }
    function messageElements() {
        // モーダル表示中は背後の通知が見えないため、モーダル内にも同じ通知を出す
        const els = [$("message")];
        for (const [modalId, messageId] of [["effectGrantModal", "effectModalMessage"], ["fieldGrantModal", "fieldModalMessage"]]) {
            const modal = $(modalId);
            const modalMessage = $(messageId);
            if (modal && modalMessage && !modal.classList.contains("d-none")) els.push(modalMessage);
        }
        return els;
    }
    function showMessage(text, kind) {
        cancelMessageTimers(); // 表示中・フェード中でも新しい通知でタイマーを仕切り直す
        const els = messageElements();
        for (const el of els) {
            el.className = `alert alert-${kind || "info"}`;
            el.textContent = text;
        }
        messageTimer = setTimeout(() => {
            messageTimer = null;
            for (const el of els) el.classList.add("buff-message-fading");
            messageFadeTimer = setTimeout(() => {
                messageFadeTimer = null;
                for (const el of els) {
                    el.className = "alert d-none";
                    el.textContent = "";
                }
            }, MESSAGE_FADE_MS);
        }, MESSAGE_SHOW_MS);
    }
    function clearMessage() {
        cancelMessageTimers();
        for (const id of ["message", "effectModalMessage", "fieldModalMessage"]) {
            const el = $(id);
            if (!el) continue;
            el.className = "alert d-none";
            el.textContent = "";
        }
    }

    function battleId() { return BATTLE_ID; }
    // revisionは手入力させず保存値だけを使う。初回GET同期前は未取得のため0を送る（従来の初期値と同じ）
    function currentRevision() { return state.revision ?? 0; }
    // revisionの保存: 次回更新・ポーリングで使う
    function saveRevision(value) {
        if (value === null || value === undefined || value === "") return false;
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0) return false;
        state.revision = n;
        return true;
    }
    // レスポンス本文（あれば）からrevisionを取り出して保存する
    function saveRevisionFrom(data) {
        if (!data || typeof data !== "object") return false;
        const root = pick(data, "data", "Data", "result", "Result") || data;
        const battle = pick(root, "battle", "Battle") || root;
        return saveRevision(pick(battle, "revision", "Revision"));
    }
    function canUpdate() { return state.connected; }

    async function api(method, path, body) {
        const res = await fetch(`/Trpg/Api/${path}`, {
            method,
            headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
            body: body !== undefined ? JSON.stringify(body) : undefined
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* 本文なし/非JSON */ }
        if (!res.ok) {
            const msg = pick(data, "errorMessage", "ErrorMessage", "message") || `HTTP ${res.status}`;
            const code = pick(data, "errorCode", "ErrorCode");
            const err = new Error(code ? `${msg} (${code})` : msg);
            err.status = res.status;
            err.code = code;
            throw err;
        }
        if (res.status === 204) return { unchanged: true }; // revision一致（本文なし）
        return data;
    }

    // 更新系API共通: 保存済みrevisionを付けて送る。正常時レスポンスは本文なし（設計書）で
    // 更新1回につきREVISIONが1加算されるため、成功したら保存値を+1する（本文にあればそちらを優先）
    async function update(method, path, body, doneText, onSuccess) {
        if (!canUpdate()) {
            showMessage("通信切断中は更新できません。接続が回復するまで待ってください。", "warning");
            return false;
        }
        clearMessage();
        try {
            const sentRevision = currentRevision();
            let result;
            if (method === "DELETE") {
                result = await api(method, `${path}?revision=${sentRevision}`);
            } else {
                result = await api(method, path, { ...(body || {}), revision: sentRevision });
            }
            if (!saveRevisionFrom(result)) saveRevision(sentRevision + 1);
            showMessage(doneText, "success");
            if (onSuccess) onSuccess();
            await refresh();
            return true;
        } catch (e) {
            if (e.status === 409 || e.code === "REVISION_CONFLICT") {
                showMessage("revisionが競合しました。最新の戦闘状態を取得し直します。もう一度操作してください。", "warning");
                await refresh(true); // 保存値を渡さず全取得して正しいrevisionへ同期
            } else {
                showMessage(`失敗: ${e.message}`, "danger");
                await refresh();
            }
            return false;
        }
    }

    function normalize(raw) {
        const root = pick(raw, "data", "Data", "result", "Result") || raw || {};
        const battle = pick(root, "battle", "Battle") || root;
        state.round = pick(battle, "round", "Round");
        saveRevision(pick(battle, "revision", "Revision")); // 無ければ保存済みの値を保持
        state.characters = (pick(root, "characters", "Characters") || []).map((c) => ({
            id: pick(c, "id", "Id"),
            name: pick(c, "name", "Name") || `#${pick(c, "id", "Id")}`,
            groupId: pick(c, "groupId", "GroupId", "characterGroupId", "CharacterGroupId")
        }));
        state.groups = (pick(root, "groups", "Groups", "characterGroups", "CharacterGroups") || []).map((g) => ({
            id: pick(g, "id", "Id"),
            name: pick(g, "name", "Name") || `グループ${pick(g, "id", "Id")}`,
            status: pick(g, "status", "Status") ?? 0
        }));
        state.effects = (pick(root, "effects", "Effects") || []).map((e) => ({
            id: pick(e, "id", "Id"),
            casterId: pick(e, "casterId", "CasterId"),
            targetId: pick(e, "targetId", "TargetId"),
            name: pick(e, "name", "Name"),
            remainingTurns: pick(e, "remainingTurns", "RemainingTurns"),
            remainingKnown: "remainingTurns" in e || "RemainingTurns" in e,
            description: pick(e, "description", "Description")
        }));
        state.fieldEffects = (pick(root, "fieldEffects", "FieldEffects") || []).map((e) => ({
            id: pick(e, "id", "Id"),
            casterId: pick(e, "casterId", "CasterId"),
            name: pick(e, "name", "Name"),
            centerX: pick(e, "centerX", "CenterX"),
            centerY: pick(e, "centerY", "CenterY"),
            radius: pick(e, "radius", "Radius"),
            remainingTurns: pick(e, "remainingTurns", "RemainingTurns"),
            remainingKnown: "remainingTurns" in e || "RemainingTurns" in e,
            description: pick(e, "description", "Description")
        }));
    }


    // タイムラインのバーにマウスオーバー/フォーカス/タップで説明ツールチップを出す
    const effectTooltip = document.createElement("div");
    effectTooltip.className = "buff-tooltip";
    effectTooltip.setAttribute("role", "tooltip");
    effectTooltip.hidden = true;
    document.body.appendChild(effectTooltip);
    let tooltipPinnedBar = null; // タップで固定表示中のバー

    function effectRemainingLabel(e) {
        if (e.remainingKnown === false) return "残り不明";
        if (e.remainingTurns === null || e.remainingTurns === undefined) return "永続";
        return `残り${e.remainingTurns}ターン`;
    }
    function effectSummary(e) {
        const desc = (e.description ?? "").trim();
        return `${e.name ?? ""}。対象: ${charName(e.targetId)}、術者: ${charName(e.casterId)}、${effectRemainingLabel(e)}。${desc || "説明なし"}`;
    }
    function fieldSummary(e) {
        const desc = (e.description ?? "").trim();
        return `${e.name ?? ""}。術者: ${charName(e.casterId)}、中心 (${e.centerX}, ${e.centerY})、半径${e.radius}m、${effectRemainingLabel(e)}。${desc || "説明なし"}`;
    }
    // キャラクタ効果バーとフィールド効果カードで共通の説明ツールチップ
    function showEffectTooltip(el, x, y) {
        const isField = el.dataset.fieldIdx !== undefined;
        const e = isField ? state.fieldEffects[Number(el.dataset.fieldIdx)]
                          : state.effects[Number(el.dataset.effectIdx)];
        if (!e) { hideEffectTooltip(); return; }
        // ユーザー入力（効果名・説明）はtextContentで入れてHTMLとして解釈させない
        effectTooltip.textContent = "";
        const title = document.createElement("div");
        title.className = "buff-tooltip-title";
        title.textContent = `${isField ? "◎ " : "✦ "}${e.name ?? ""}`;
        const meta = document.createElement("div");
        meta.className = "buff-tooltip-meta";
        meta.textContent = isField
            ? `術者: ${charName(e.casterId)} / 中心 (${e.centerX}, ${e.centerY}) / 半径${e.radius}m / ${effectRemainingLabel(e)}`
            : `対象: ${charName(e.targetId)} / 術者: ${charName(e.casterId)} / ${effectRemainingLabel(e)}`;
        const desc = document.createElement("div");
        desc.className = "buff-tooltip-desc";
        desc.textContent = (e.description ?? "").trim() || "（説明なし）";
        effectTooltip.append(title, meta, desc);
        effectTooltip.hidden = false;
        moveEffectTooltip(x, y);
    }
    function moveEffectTooltip(x, y) {
        if (effectTooltip.hidden) return;
        const margin = 8, offset = 14;
        const w = effectTooltip.offsetWidth, h = effectTooltip.offsetHeight;
        let left = x + offset, top = y + offset;
        if (left + w > window.innerWidth - margin) left = x - w - offset;
        if (top + h > window.innerHeight - margin) top = y - h - offset;
        effectTooltip.style.left = `${Math.max(margin, left)}px`;
        effectTooltip.style.top = `${Math.max(margin, top)}px`;
    }
    function hideEffectTooltip() {
        effectTooltip.hidden = true;
        tooltipPinnedBar = null;
    }
    // バー/カードはポーリング再描画で差し替わるため、親要素への委任で受ける
    (function initEffectTooltip() {
        const containers = [$("effectChart"), $("fieldEffectsArea")].filter(Boolean);
        if (!containers.length) return;
        const targetOf = (ev) => ev.target.closest ? ev.target.closest(".buff-bar, .buff-field-card") : null;
        for (const container of containers) {
            container.addEventListener("mouseover", (ev) => {
                const el = targetOf(ev);
                if (el && !tooltipPinnedBar) showEffectTooltip(el, ev.clientX, ev.clientY);
            });
            container.addEventListener("mousemove", (ev) => {
                const el = targetOf(ev);
                if (!el) return;
                if (effectTooltip.hidden && !tooltipPinnedBar) showEffectTooltip(el, ev.clientX, ev.clientY);
                else if (!tooltipPinnedBar) moveEffectTooltip(ev.clientX, ev.clientY);
            });
            container.addEventListener("mouseout", (ev) => {
                const el = targetOf(ev);
                if (el && !tooltipPinnedBar && !el.contains(ev.relatedTarget)) hideEffectTooltip();
            });
            container.addEventListener("focusin", (ev) => {
                const el = targetOf(ev);
                if (!el) return;
                const r = el.getBoundingClientRect();
                showEffectTooltip(el, r.left, r.bottom);
            });
            container.addEventListener("focusout", (ev) => {
                const el = targetOf(ev);
                if (el && !tooltipPinnedBar && !el.contains(ev.relatedTarget)) hideEffectTooltip();
            });
            // タッチ等: タップで表示/非表示を切り替える。×は確認してから剥奪
            container.addEventListener("click", (ev) => {
                const el = targetOf(ev);
                if (!el) return;
                const removeBtn = ev.target.closest ? ev.target.closest(".buff-bar-remove, .buff-field-remove") : null;
                if (removeBtn) {
                    const isField = el.dataset.fieldIdx !== undefined;
                    const e = isField ? state.fieldEffects[Number(el.dataset.fieldIdx)]
                                      : state.effects[Number(el.dataset.effectIdx)];
                    hideEffectTooltip();
                    if (!e || e.id === undefined || e.id === null) return;
                    if (!window.confirm(`「${e.name ?? ""}」を剥奪しますか？`)) return;
                    if (isField) update("DELETE", `field-effects/${e.id}`, undefined, "フィールド効果を剥奪しました。");
                    else update("DELETE", `effects/${e.id}`, undefined, "効果を剥奪しました。");
                    return;
                }
                if (tooltipPinnedBar === el) { hideEffectTooltip(); return; }
                tooltipPinnedBar = el;
                showEffectTooltip(el, ev.clientX, ev.clientY);
                tooltipPinnedBar = el; // show側で解除されないよう再設定
            });
        }
        document.addEventListener("click", (ev) => {
            if (tooltipPinnedBar && !containers.some((c) => c.contains(ev.target))) hideEffectTooltip();
        });
        window.addEventListener("scroll", () => { if (!tooltipPinnedBar) hideEffectTooltip(); }, true);
    })();

    // キャラクタ効果タイムライン: 対象ごとに残りターン分のバーを引く
    function renderEffectChart() {
        const el = $("effectChart");
        const effects = state.effects;
        const targetIds = [...new Set([
            ...state.characters.map((c) => c.id),
            ...effects.map((e) => e.targetId)
        ])];
        if (!targetIds.length) {
            el.innerHTML = `<p class="text-muted mb-0">戦闘状態を取得できていません。接続が回復すると自動で表示されます。</p>`;
            return;
        }
        const finite = effects.map((e) => e.remainingTurns).filter((t) => typeof t === "number");
        const horizon = Math.min(18, Math.max(5, ...finite, 0)); // 表示上限18ターン、超過は切り捨て表示
        const ticks = Array.from({ length: horizon + 1 }, (_, i) => `<span>${i === 0 ? "今" : `+${i}`}</span>`).join("");
        const rows = targetIds.map((targetId) => {
            const mine = effects.filter((e) => e.targetId === targetId).slice().sort((a, b) =>
                (a.remainingTurns ?? Infinity) - (b.remainingTurns ?? Infinity));
            const bars = mine.length ? mine.map((e) => {
                const label = `${esc(e.name)}（術者: ${esc(charName(e.casterId))}）`;
                // マウスオーバーで説明ツールチップ（委任ハンドラが data-effect-idx で引く）
                const attrs = `tabindex="0" data-effect-idx="${effects.indexOf(e)}" aria-label="${esc(effectSummary(e))}"`;
                // 右端の×で剥奪（確認あり）。切断中は無効化する
                const removeBtn = `<button type="button" class="buff-bar-remove" aria-label="${esc(e.name)}を剥奪" title="剥奪"${state.connected ? "" : " disabled"}>×</button>`;
                if (e.remainingKnown === false) {
                    return `<div class="buff-bar buff-bar-unknown" ${attrs}><span class="buff-bar-label">${label} 残り不明</span>${removeBtn}</div>`;
                }
                if (e.remainingTurns === null || e.remainingTurns === undefined) {
                    return `<div class="buff-bar buff-bar-permanent" ${attrs}><span class="buff-bar-label">${label} ∞ 永続</span>${removeBtn}</div>`;
                }
                const t = e.remainingTurns;
                const cls = t <= 1 ? " buff-bar-soon" : t === 2 ? " buff-bar-warn" : "";
                const width = Math.min(t, horizon) / horizon * 100;
                const clipped = t > horizon ? " »" : "";
                return `<div class="buff-bar${cls}" style="width:${width}%" ${attrs}><span class="buff-bar-label">${label} 残り${t}ターン${clipped}</span>${removeBtn}</div>`;
            }).join("") : `<div class="buff-chart-empty">効果なし</div>`;
            return `<div class="buff-chart-row"><div class="buff-chart-name">${esc(charName(targetId))}</div>
                <div class="buff-chart-lane" style="--buff-horizon:${horizon}">${bars}</div></div>`;
        }).join("");
        el.innerHTML = `<div class="buff-chart">
            <div class="buff-chart-row buff-chart-axis"><div>対象＼残り</div>
            <div class="buff-chart-lane">${ticks}</div></div>${rows}</div>`;
    }

    function render() {
        const badge = $("connBadge");
        badge.textContent = state.connected ? "接続中" : "切断中（最終取得情報を表示）";
        badge.className = `badge ${state.connected ? "bg-success" : "bg-danger"}`;
        $("effectGrantOpenBtn").disabled = !state.connected;
        $("fieldGrantOpenBtn").disabled = !state.connected;
        $("roundLabel").textContent = state.round ?? "-";
        $("revisionLabel").textContent = state.revision ?? "-";

        // グループ（カード型GUI: 状態色・メンバーチップ・進捗ピップ、押して手番切替）
        const ga = $("groupsArea");
        if (!state.groups.length) {
            ga.innerHTML = `<p class="text-muted mb-0">戦闘状態を取得できていません。接続が回復すると自動で表示されます。</p>`;
        } else {
            const done = state.groups.filter((g) => g.status === 2).length;
            const pips = state.groups.map((g) =>
                `<span class="buff-pip buff-pip-${g.status}" title="${esc(g.name)}: ${STATUS_LABEL[g.status] || g.status}"></span>`).join("");
            const cards = state.groups.map((g) => {
                const members = state.characters.filter((c) => c.groupId === g.id);
                const chips = members.length ? members.map((c) =>
                    `<span class="buff-member"><span class="buff-avatar" aria-hidden="true">${esc([...String(c.name)][0] || "?")}</span>${esc(c.name)}</span>`).join("")
                    : `<span class="buff-member buff-member-none">メンバー不明</span>`;
                const meta = {
                    0: { cls: "waiting", icon: "○", action: "▶ 手番開始" },
                    1: { cls: "active", icon: "▶", action: "■ 手番終了" },
                    2: { cls: "done", icon: "✓", action: "✓ 行動済" }
                }[g.status] || { cls: "waiting", icon: "?", action: "手番切替" };
                const clickable = g.status === 0 || g.status === 1;
                return `<button type="button" class="buff-group-card buff-group-${meta.cls}" data-group="${g.id}"
                        aria-pressed="${g.status === 1}" ${clickable ? "" : "disabled"}
                        aria-label="${esc(g.name)} ${STATUS_LABEL[g.status] || g.status}${clickable ? `。押すと${g.status === 0 ? "手番開始" : "手番終了"}` : ""}"
                        title="${clickable ? meta.action : "行動済（ラウンド更新でリセット）"}">
                    <span class="buff-group-head">
                        <span class="buff-group-icon" aria-hidden="true">${meta.icon}</span>
                        <span class="buff-group-name">${esc(g.name)}</span>
                        <span class="badge ${STATUS_CLASS[g.status] || "bg-secondary"} ms-auto">${STATUS_LABEL[g.status] || g.status}</span>
                    </span>
                    <span class="buff-members">${chips}</span>
                    <span class="buff-group-action">${meta.action}</span>
                </button>`;
            }).join("");
            ga.innerHTML = `<div class="buff-group-progress">
                    <span>このラウンドの進行 <strong>${done} / ${state.groups.length}</strong> グループ行動済</span>
                    <span class="buff-pips" aria-hidden="true">${pips}</span>
                </div>
                <div class="buff-group-grid">${cards}</div>`;
            ga.querySelectorAll("[data-group]").forEach((b) =>
                b.addEventListener("click", () => update("PATCH", `groups/${b.dataset.group}`, {}, "手番を更新しました。")));
        }

        // 術者・対象の選択肢（取得済みキャラクタから選ぶ）
        for (const selId of ["effectCaster", "fieldCaster"]) {
            const sel = $(selId);
            const prev = sel.value;
            sel.innerHTML = state.characters.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
            if (prev) sel.value = prev;
        }
        const targets = $("effectTargets");
        const checked = new Set([...targets.querySelectorAll("input:checked")].map((i) => i.value));
        targets.innerHTML = state.characters.map((c) =>
            `<label class="form-check"><input type="checkbox" class="form-check-input" value="${c.id}" ${checked.has(String(c.id)) ? "checked" : ""}> ${esc(c.name)}</label>`).join("");

        // 効果一覧
        $("effectsBody").innerHTML = state.effects.length ? state.effects.map((e) => `<tr>
            <td>${esc(charName(e.targetId))}</td><td>${esc(e.name)}</td><td>${esc(charName(e.casterId))}</td>
            <td>${turnsLabel(e.remainingTurns)}</td><td>${esc(e.description)}</td>
            <td><button type="button" class="btn btn-sm btn-outline-danger" data-del-effect="${e.id}">剥奪</button></td></tr>`).join("")
            : `<tr><td colspan="6" class="text-muted">有効な効果はありません</td></tr>`;
        // フィールド効果はカード表示（ホバーで説明、×で剥奪）
        $("fieldEffectsArea").innerHTML = state.fieldEffects.length
            ? `<div class="buff-field-grid">${state.fieldEffects.map((e, idx) => {
                const remainCls = e.remainingKnown === false ? " buff-field-card-unknown"
                    : e.remainingTurns === null || e.remainingTurns === undefined ? " buff-field-card-permanent"
                    : e.remainingTurns <= 1 ? " buff-field-card-soon" : e.remainingTurns === 2 ? " buff-field-card-warn" : "";
                return `<div class="buff-field-card${remainCls}" tabindex="0" data-field-idx="${idx}" aria-label="${esc(fieldSummary(e))}">
                    <span class="buff-field-card-icon" aria-hidden="true">◎</span>
                    <span class="buff-field-card-main">
                        <span class="buff-field-card-name">${esc(e.name)}</span>
                        <span class="buff-field-card-meta">
                            <span class="buff-chip">術者 ${esc(charName(e.casterId))}</span>
                            <span class="buff-chip">中心 (${esc(e.centerX)}, ${esc(e.centerY)})</span>
                            <span class="buff-chip">半径 ${esc(e.radius)}m</span>
                            <span class="buff-chip buff-chip-remain">${esc(effectRemainingLabel(e))}</span>
                        </span>
                    </span>
                    <button type="button" class="buff-field-remove" aria-label="${esc(e.name)}を剥奪" title="剥奪"${state.connected ? "" : " disabled"}>×</button>
                </div>`;
            }).join("")}</div>`
            : `<p class="text-muted mb-0">有効なフィールド効果はありません</p>`;
        renderEffectChart();
        document.querySelectorAll("[data-del-effect]").forEach((b) =>
            b.addEventListener("click", () => update("DELETE", `effects/${b.dataset.delEffect}`, undefined, "効果を剥奪しました。")));
    }

    // 保存済みrevisionを渡して取得する（一致すれば204で保持状態のまま、不一致なら全状態が返る）
    async function refresh(forceFull) {
        try {
            const query = !forceFull && state.revision !== null ? `?revision=${state.revision}` : "";
            const data = await api("GET", `battles/${battleId()}${query}`);
            if (!(data && data.unchanged)) {
                normalize(data);
            }
            state.connected = true;
        } catch {
            state.connected = false;
        }
        render();
    }

    function casterId(selId) {
        return parseInt($(selId).value, 10);
    }
    function turns(turnsId, permanentId) {
        return $(permanentId).checked ? null : parseInt($(turnsId).value, 10);
    }

    // 付与モーダル共通（キャラ効果/フィールド効果）: 背景・Esc・×で閉じ、フォーカスを閉じ込める
    function setupGrantModal(modalId, openBtnId, closeAttr, focusId, messageId, onOpen) {
        const modal = $(modalId);
        const openBtn = $(openBtnId);
        function open() {
            modal.classList.remove("d-none");
            document.body.classList.add("buff-modal-open");
            if (onOpen) onOpen();
            $(focusId).focus();
        }
        function close() {
            if (modal.classList.contains("d-none")) return;
            modal.classList.add("d-none");
            document.body.classList.remove("buff-modal-open");
            // モーダル内の通知だけ消す（成功通知は画面側でそのままフェードさせる）
            const modalMessage = $(messageId);
            modalMessage.className = "alert d-none";
            modalMessage.textContent = "";
            openBtn.focus();
        }
        openBtn.addEventListener("click", open);
        modal.querySelectorAll(`[${closeAttr}]`).forEach((b) => b.addEventListener("click", close));
        modal.addEventListener("click", (ev) => {
            if (ev.target === modal) close(); // 背景クリックで閉じる
        });
        document.addEventListener("keydown", (ev) => {
            if (modal.classList.contains("d-none")) return;
            if (ev.key === "Escape") { close(); return; }
            if (ev.key !== "Tab") return;
            const focusables = [...modal.querySelectorAll(
                "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])")]
                .filter((el) => el.offsetParent !== null);
            if (!focusables.length) return;
            const first = focusables[0], last = focusables[focusables.length - 1];
            if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
            else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
        });
        return { open, close };
    }
    const effectModalCtl = setupGrantModal(
        "effectGrantModal", "effectGrantOpenBtn", "data-effect-modal-close", "effectCaster", "effectModalMessage");
    // フィールド効果モーダル: 範囲プレビュー（円の大きさ＝半径）と永続スイッチをGUIらしく連動させる
    function updateFieldPreview() {
        const radius = parseInt($("fieldRadius").value, 10);
        const r = Number.isFinite(radius) && radius > 0 ? radius : 0;
        const size = Math.max(18, Math.min(96, 18 + r * 6)); // 見た目用の縮尺（実寸比ではない）
        const circle = $("fieldPreviewCircle");
        circle.style.width = `${size}px`;
        circle.style.height = `${size}px`;
        $("fieldPreviewLabel").textContent =
            `中心 (${$("fieldCenterX").value || 0}, ${$("fieldCenterY").value || 0}) / 半径 ${r}m`;
        $("fieldTurns").disabled = $("fieldPermanent").checked;
    }
    for (const id of ["fieldCenterX", "fieldCenterY", "fieldRadius", "fieldPermanent"]) {
        $(id).addEventListener("input", updateFieldPreview);
        $(id).addEventListener("change", updateFieldPreview);
    }
    const fieldModalCtl = setupGrantModal(
        "fieldGrantModal", "fieldGrantOpenBtn", "data-field-modal-close", "fieldCaster", "fieldModalMessage",
        updateFieldPreview);

    $("effectForm").addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const targetIds = [...$("effectTargets").querySelectorAll("input:checked")].map((i) => parseInt(i.value, 10));
        if (!targetIds.length) { showMessage("対象を1人以上選んでください。", "warning"); return; }
        const body = {
            casterId: casterId("effectCaster"),
            targetIds,
            name: $("effectName").value.trim(),
            description: $("effectDescription").value.trim() || null,
            remainingTurns: turns("effectTurns", "effectPermanent")
        };
        // 成功したらモーダルを閉じる。失敗・競合・切断時は開いたまま通知を見せる
        if (await update("PUT", "effects", body, "効果を付与しました。")) effectModalCtl.close();
    });

    $("fieldForm").addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const ok = await update("POST", "field-effects", {
            casterId: casterId("fieldCaster"),
            name: $("fieldName").value.trim(),
            centerX: parseInt($("fieldCenterX").value, 10),
            centerY: parseInt($("fieldCenterY").value, 10),
            radius: parseInt($("fieldRadius").value, 10),
            description: $("fieldDescription").value.trim() || null,
            remainingTurns: turns("fieldTurns", "fieldPermanent")
        }, "フィールド効果を付与しました。");
        if (ok) fieldModalCtl.close();
    });

    $("roundBtn").addEventListener("click", () =>
        update("PATCH", `battles/${battleId()}/round`, {}, "ラウンドを更新しました。"));
    $("undoBtn").addEventListener("click", () =>
        update("POST", `battles/${battleId()}/undo`, {}, "Undoしました。"));
    $("redoBtn").addEventListener("click", () =>
        update("POST", `battles/${battleId()}/redo`, {}, "Redoしました。"));
    $("refreshBtn").addEventListener("click", refresh);

    refresh();
    // ポーリング間隔は appsettings の Trpg:PollingIntervalSeconds（秒、既定2秒）。
    const pollingSeconds = Number(app.dataset.pollingIntervalSeconds);
    const pollingMs = (Number.isFinite(pollingSeconds) && pollingSeconds > 0
        ? Math.max(pollingSeconds, 0.5)
        : 2) * 1000;
    setInterval(refresh, pollingMs);
})();
