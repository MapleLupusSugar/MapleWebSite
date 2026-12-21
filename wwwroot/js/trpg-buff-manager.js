// TRPGバフ管理ツール（ブラウザ側）
// BackEnd更新系API（TRPG_API_DESIGN v0.1）へ WebApp の中継 /Trpg/Api/* 経由でアクセスする。
// 戦闘状態取得GETは未定義のため、GET /Trpg/Api/battles/{id} が成功したら自動同期、
// 失敗中は手動モード（ID手入力）で更新系だけ操作できる。戦闘IDは設定値の表示のみ、revisionは保存値のみ使う。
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
        round: null,
        localEffects: [] // 手動モードで付与した分（未同期。GET成功で破棄）
    };
    const STATUS_LABEL = { 0: "未行動", 1: "行動中", 2: "行動済" };
    const STATUS_CLASS = { 0: "bg-secondary", 1: "bg-success", 2: "bg-dark" };

    const BATTLE_ID = parseInt(app.dataset.battleId, 10) || 1; // 設定 Trpg:BattleId（表示のみ、編集不可）

    // 付与フォームの折りたたみ（状態はセッション中だけ記憶、初期は展開）
    document.querySelectorAll(".buff-collapse-btn").forEach((btn) => {
        const body = $(btn.dataset.collapseTarget);
        if (!body) return;
        const key = `buff-collapse:${btn.dataset.collapseTarget}`;
        const apply = (collapsed) => {
            body.classList.toggle("d-none", collapsed);
            btn.setAttribute("aria-expanded", String(!collapsed));
            btn.textContent = collapsed ? "開く" : "畳む";
        };
        try { apply(sessionStorage.getItem(key) === "1"); } catch { apply(false); }
        btn.addEventListener("click", () => {
            const collapsed = !body.classList.contains("d-none");
            apply(collapsed);
            try { sessionStorage.setItem(key, collapsed ? "1" : "0"); } catch { /* 記憶できなくても動作は継続 */ }
        });
    });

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
    function showMessage(text, kind) {
        const el = $("message");
        cancelMessageTimers(); // 表示中・フェード中でも新しい通知でタイマーを仕切り直す
        el.className = `alert alert-${kind || "info"}`;
        el.textContent = text;
        messageTimer = setTimeout(() => {
            messageTimer = null;
            el.classList.add("buff-message-fading");
            messageFadeTimer = setTimeout(() => {
                messageFadeTimer = null;
                el.className = "alert d-none";
                el.textContent = "";
            }, MESSAGE_FADE_MS);
        }, MESSAGE_SHOW_MS);
    }
    function clearMessage() {
        cancelMessageTimers();
        const el = $("message");
        el.className = "alert d-none";
        el.textContent = "";
    }

    function battleId() { return BATTLE_ID; }
    function manualMode() { return $("manualMode").checked; }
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
    function canUpdate() { return state.connected || manualMode(); }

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
            showMessage("通信切断中は更新できません。手動モードにするか、接続を回復してください。", "warning");
            return;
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
        } catch (e) {
            if (e.status === 409 || e.code === "REVISION_CONFLICT") {
                showMessage("revisionが競合しました。最新の戦闘状態を取得し直します。もう一度操作してください。", "warning");
                await refresh(true); // 保存値を渡さず全取得して正しいrevisionへ同期
            } else {
                showMessage(`失敗: ${e.message}`, "danger");
                await refresh();
            }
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
            description: pick(e, "description", "Description")
        }));
    }


    // キャラクタ効果タイムライン: 対象ごとに残りターン分のバーを引く
    function renderEffectChart() {
        const el = $("effectChart");
        const effects = state.effects.length ? state.effects : state.localEffects;
        const targetIds = [...new Set([
            ...state.characters.map((c) => c.id),
            ...effects.map((e) => e.targetId)
        ])];
        if (!targetIds.length) {
            el.innerHTML = `<p class="text-muted mb-0">戦闘状態を取得できていません。手動モードで付与した効果は、ここに未同期として表示されます。</p>`;
            return;
        }
        const finite = effects.map((e) => e.remainingTurns).filter((t) => typeof t === "number");
        const horizon = Math.min(20, Math.max(5, ...finite, 0)); // 表示上限20ターン、超過は切り捨て表示
        const ticks = Array.from({ length: horizon + 1 }, (_, i) => `<span>${i === 0 ? "今" : `+${i}`}</span>`).join("");
        const rows = targetIds.map((targetId) => {
            const mine = effects.filter((e) => e.targetId === targetId).slice().sort((a, b) =>
                (a.remainingTurns ?? Infinity) - (b.remainingTurns ?? Infinity));
            const bars = mine.length ? mine.map((e) => {
                const label = `${esc(e.name)}（術者: ${esc(charName(e.casterId))}）`;
                if (e.remainingKnown === false) {
                    return `<div class="buff-bar buff-bar-unknown" title="${label}">${label} 残り不明</div>`;
                }
                if (e.remainingTurns === null || e.remainingTurns === undefined) {
                    return `<div class="buff-bar buff-bar-permanent" title="${label} 永続">${label} ∞ 永続</div>`;
                }
                const t = e.remainingTurns;
                const cls = t <= 1 ? " buff-bar-soon" : t === 2 ? " buff-bar-warn" : "";
                const width = Math.min(t, horizon) / horizon * 100;
                const clipped = t > horizon ? " »" : "";
                return `<div class="buff-bar${cls}" style="width:${width}%" title="${label} 残り${t}ターン">${label} 残り${t}ターン${clipped}</div>`;
            }).join("") : `<div class="buff-chart-empty">効果なし</div>`;
            return `<div class="buff-chart-row"><div class="buff-chart-name">${esc(charName(targetId))}</div>
                <div class="buff-chart-lane" style="--buff-horizon:${horizon}">${bars}</div></div>`;
        }).join("");
        const unsynced = !state.effects.length && state.localEffects.length
            ? `<p class="text-warning small mb-2">未同期（手動モードで付与した分のみ表示。残りは付与時の値）</p>` : "";
        el.innerHTML = `<div class="buff-chart">${unsynced}
            <div class="buff-chart-row buff-chart-axis"><div>対象＼残り</div>
            <div class="buff-chart-lane">${ticks}</div></div>${rows}</div>`;
    }

    function render() {
        const badge = $("connBadge");
        badge.textContent = state.connected ? "接続中" : "切断中（最終取得情報を表示）";
        badge.className = `badge ${state.connected ? "bg-success" : "bg-danger"}`;
        $("roundLabel").textContent = state.round ?? "-";
        $("revisionLabel").textContent = state.revision ?? "-";

        // グループ（カード型GUI: 状態色・メンバーチップ・進捗ピップ、押して手番切替）
        const ga = $("groupsArea");
        if (!state.groups.length) {
            ga.innerHTML = `<div class="buff-group-manual">
                <p class="text-muted mb-2">戦闘状態を取得できていません。手動モードではグループIDを直接指定してください。</p>
                <span class="input-group" style="max-width:360px">
                    <input id="manualGroupId" type="number" min="1" class="form-control" placeholder="グループID">
                    <button id="manualGroupBtn" type="button" class="btn btn-primary">▶ 手番開始 / ■ 終了</button>
                </span></div>`;
            const btn = $("manualGroupBtn");
            if (btn) btn.addEventListener("click", () => {
                const id = parseInt($("manualGroupId").value, 10);
                if (id > 0) update("PATCH", `groups/${id}`, {}, "手番を更新しました。");
            });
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

        // 術者・対象の選択肢（キャラクタが取れたときだけ表示）
        const hasChars = state.characters.length > 0;
        for (const selId of ["effectCaster", "fieldCaster"]) {
            const sel = $(selId);
            sel.classList.toggle("d-none", !hasChars);
            if (hasChars) {
                const prev = sel.value;
                sel.innerHTML = state.characters.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
                if (prev) sel.value = prev;
            }
        }
        $("effectCasterId").classList.toggle("d-none", hasChars);
        $("fieldCasterId").classList.toggle("d-none", hasChars);
        $("effectCasterId").required = !hasChars;
        $("fieldCasterId").required = !hasChars;
        const targets = $("effectTargets");
        targets.classList.toggle("d-none", !hasChars);
        $("effectTargetIds").classList.toggle("d-none", hasChars);
        if (hasChars) {
            const checked = new Set([...targets.querySelectorAll("input:checked")].map((i) => i.value));
            targets.innerHTML = state.characters.map((c) =>
                `<label class="form-check"><input type="checkbox" class="form-check-input" value="${c.id}" ${checked.has(String(c.id)) ? "checked" : ""}> ${esc(c.name)}</label>`).join("");
        }

        // 効果一覧
        $("effectsBody").innerHTML = state.effects.length ? state.effects.map((e) => `<tr>
            <td>${esc(charName(e.targetId))}</td><td>${esc(e.name)}</td><td>${esc(charName(e.casterId))}</td>
            <td>${turnsLabel(e.remainingTurns)}</td><td>${esc(e.description)}</td>
            <td><button type="button" class="btn btn-sm btn-outline-danger" data-del-effect="${e.id}">剥奪</button></td></tr>`).join("")
            : `<tr><td colspan="6" class="text-muted">有効な効果はありません（未取得の場合は手動モードでID指定剥奪は未対応）</td></tr>`;
        $("fieldEffectsBody").innerHTML = state.fieldEffects.length ? state.fieldEffects.map((e) => `<tr>
            <td>${esc(e.name)}</td><td>${esc(charName(e.casterId))}</td>
            <td>(${e.centerX}, ${e.centerY})</td><td>${e.radius}m</td>
            <td>${turnsLabel(e.remainingTurns)}</td><td>${esc(e.description)}</td>
            <td><button type="button" class="btn btn-sm btn-outline-danger" data-del-field="${e.id}">剥奪</button></td></tr>`).join("")
            : `<tr><td colspan="7" class="text-muted">有効なフィールド効果はありません</td></tr>`;
        renderEffectChart();
        document.querySelectorAll("[data-del-effect]").forEach((b) =>
            b.addEventListener("click", () => update("DELETE", `effects/${b.dataset.delEffect}`, undefined, "効果を剥奪しました。")));
        document.querySelectorAll("[data-del-field]").forEach((b) =>
            b.addEventListener("click", () => update("DELETE", `field-effects/${b.dataset.delField}`, undefined, "フィールド効果を剥奪しました。")));
    }

    // 保存済みrevisionを渡して取得する（一致すれば204で保持状態のまま、不一致なら全状態が返る）
    async function refresh(forceFull) {
        try {
            const query = !forceFull && state.revision !== null ? `?revision=${state.revision}` : "";
            const data = await api("GET", `battles/${battleId()}${query}`);
            if (!(data && data.unchanged)) {
                normalize(data);
                state.localEffects = []; // 同期できたので手動分の仮表示は破棄
            }
            state.connected = true;
        } catch {
            state.connected = false;
        }
        render();
    }

    function casterId(selId, inputId) {
        return state.characters.length
            ? parseInt($(selId).value, 10)
            : parseInt($(inputId).value, 10);
    }
    function turns(turnsId, permanentId) {
        return $(permanentId).checked ? null : parseInt($(turnsId).value, 10);
    }

    $("effectForm").addEventListener("submit", (ev) => {
        ev.preventDefault();
        let targetIds;
        if (state.characters.length) {
            targetIds = [...$("effectTargets").querySelectorAll("input:checked")].map((i) => parseInt(i.value, 10));
        } else {
            targetIds = $("effectTargetIds").value.split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => n > 0);
        }
        if (!targetIds.length) { showMessage("対象を1人以上選んでください。", "warning"); return; }
        const body = {
            casterId: casterId("effectCaster", "effectCasterId"),
            targetIds,
            name: $("effectName").value.trim(),
            description: $("effectDescription").value.trim() || null,
            remainingTurns: turns("effectTurns", "effectPermanent")
        };
        update("PUT", "effects", body, "効果を付与しました。", () => {
            if (!state.connected) { // 未同期の間だけタイムラインへ仮表示（同名・同対象は上書き）
                for (const targetId of targetIds) {
                    state.localEffects = state.localEffects.filter(
                        (e) => !(e.targetId === targetId && e.name === body.name));
                    state.localEffects.push({ targetId, casterId: body.casterId, name: body.name,
                        remainingTurns: body.remainingTurns, remainingKnown: true });
                }
            }
        });
    });

    $("fieldForm").addEventListener("submit", (ev) => {
        ev.preventDefault();
        update("POST", "field-effects", {
            casterId: casterId("fieldCaster", "fieldCasterId"),
            name: $("fieldName").value.trim(),
            centerX: parseInt($("fieldCenterX").value, 10),
            centerY: parseInt($("fieldCenterY").value, 10),
            radius: parseInt($("fieldRadius").value, 10),
            description: $("fieldDescription").value.trim() || null,
            remainingTurns: turns("fieldTurns", "fieldPermanent")
        }, "フィールド効果を付与しました。");
    });

    $("roundBtn").addEventListener("click", () =>
        update("PATCH", `battles/${battleId()}/round`, {}, "ラウンドを更新しました。"));
    $("undoBtn").addEventListener("click", () =>
        update("POST", `battles/${battleId()}/undo`, {}, "Undoしました。"));
    $("redoBtn").addEventListener("click", () =>
        update("POST", `battles/${battleId()}/redo`, {}, "Redoしました。"));
    $("refreshBtn").addEventListener("click", refresh);
    $("manualMode").addEventListener("change", render);

    refresh();
    // ポーリング間隔は appsettings の Trpg:PollingIntervalSeconds（秒、既定2秒）。
    const pollingSeconds = Number(app.dataset.pollingIntervalSeconds);
    const pollingMs = (Number.isFinite(pollingSeconds) && pollingSeconds > 0
        ? Math.max(pollingSeconds, 0.5)
        : 2) * 1000;
    setInterval(refresh, pollingMs);
})();
