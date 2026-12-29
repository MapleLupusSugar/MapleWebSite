// TRPGバフ管理ツール（ブラウザ側）
// BackEnd更新系API（TRPG_API_DESIGN v0.1）へ WebApp の中継 /Trpg/Api/* 経由でアクセスする。
// 戦闘状態は GET /Trpg/Api/battles/{id} のポーリングで同期する。
// タブが非表示の間はポーリングを止め、再表示で再開する。ページ表示開始から
// 12時間が経過したらポーリングを完全に止め、再表示しても再開しない。
// 経過した時点で「再取得してください」のモーダルを出し、その再取得ボタン
// （または再読み込み・通常の再取得ボタン）で12時間のカウントはリセットされる。
// 取得できない間は切断表示のまま更新できず、接続が回復すれば自動で再開する。
// 切断が1分以上続いたら「接続できません。戦闘一覧へ戻ります。」のモーダルを出し、
// その時点でポーリングも止める（表示中の接続回復は起こらない）。OKを押したら
// 戦闘一覧（/Trpg）へ遷移する。ただし非表示・12時間経過による意図的な
// ポーリング停止は切断ではないため、その間は切断タイマーを止める。
// 戦闘IDは設定値の表示のみ、revisionは保存値のみ使う。
// 効果付与プリセットはlocalStorageに保存する（キャラ効果/フィールド効果で別一覧）。
// 術者・対象はグループ名＋キャラクタ名で保存し、呼び出し時はグループ名と
// キャラクタ名が一致するキャラクタへ優先して当てる（無ければ同名へ、
// それも無ければ未選択）。旧形式（名前のみ）のプリセットも読み込める。
// 空欄項目も空欄のまま保存・上書きし、呼び出しはモーダルへ入れるだけで送信しない。
// 剥奪・プリセット全削除の確認は画面内モーダルで行う（ブラウザ標準の
// 確認ダイアログは自動操作でキャンセルされ、無言で何も起きなくなるため）。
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

    const BATTLE_ID = parseInt(app.dataset.battleId, 10) || 1; // ルート /Trpg/Battle/{id} の戦闘ID（表示のみ、編集不可）

    // 切断が連続1分以上続いたらモーダルを出し、OKで戦闘一覧へ戻る。モーダルが
    // 出る前に回復すればタイマーを止めて遷移を取り消し、次に切断したときは
    // 改めて1分計る。モーダルが出た時点でポーリングも止める。
    const DISCONNECT_LIMIT_MS = 60 * 1000;
    let disconnectTimer = null;
    let disconnectModalPending = false; // 1分経過済みでモーダル表示待ちか
    let disconnectModalShown = false; // モーダル表示済み（ポーリング停止済み）か
    // ポーリングの寿命: ページ表示開始（このスクリプトの実行開始）から12時間。
    // 非表示の時間も含めて数え、経過後は再表示しても再開しない。
    // 再取得ボタンを押すと、その時点から12時間を数え直す。
    const POLLING_LIFETIME_MS = 12 * 60 * 60 * 1000;
    let pollingStartedAt = Date.now();
    let pollingTimer = null;    // 次回ポーリングの予約（常に最大1つ）
    let pollingExpiryTimer = null; // 12時間ちょうどで止めるためのタイマー
    let pollingInFlight = false; // ポーリング起因の取得が通信中か
    let pollingExpired = false; // 12時間経過で完全停止したか
    function cancelDisconnectTimer() {
        if (disconnectTimer !== null) {
            clearTimeout(disconnectTimer);
            disconnectTimer = null;
        }
    }
    // 12時間を過ぎていれば完全停止状態にして true を返す。
    // 非表示中はタイマーが遅延しうるため、再表示時・予約時にもここで判定する。
    function expirePollingIfNeeded() {
        if (!pollingExpired && Date.now() - pollingStartedAt >= POLLING_LIFETIME_MS) {
            pollingExpired = true;
            if (pollingTimer !== null) {
                clearTimeout(pollingTimer);
                pollingTimer = null;
            }
            cancelDisconnectTimer(); // 意図的な停止で戦闘一覧へ遷移させない
            maybeShowPollingExpiredModal();
        }
        return pollingExpired;
    }
    // 表示中でも12時間ちょうどで止める（非表示で遅延した場合は再表示時に判定）。
    function armPollingExpiryTimer() {
        if (pollingExpiryTimer !== null) clearTimeout(pollingExpiryTimer);
        pollingExpiryTimer = setTimeout(() => {
            pollingExpiryTimer = null;
            expirePollingIfNeeded();
        }, POLLING_LIFETIME_MS);
    }
    // 12時間のカウントを今から数え直す。再取得ボタン専用で、ポーリングや
    // 更新後の内部refreshでは呼ばない。取得の成否によらず押した時点でリセットする。
    function resetPollingLifetime() {
        pollingStartedAt = Date.now();
        pollingExpired = false;
        armPollingExpiryTimer();
    }
    function setConnected(connected) {
        state.connected = connected;
        if (connected) {
            cancelDisconnectTimer();
            // モーダル表示前に回復したら遷移を取り消す。表示後はポーリングを
            // 止めているので回復自体が起こらず、通信中だった取得が成功しても
            // モーダルは閉じない（OKで戦闘一覧へ戻るだけ）。
            if (!disconnectModalShown) {
                disconnectModalPending = false;
                hideDisconnectModal();
                maybeShowPollingExpiredModal(); // 経過モーダルが後ろで待っていたら出す
            }
        } else if (disconnectTimer === null && !disconnectModalPending
                && !disconnectModalShown
                && !document.hidden && !pollingExpired) {
            disconnectTimer = setTimeout(() => {
                disconnectTimer = null;
                if (!state.connected) {
                    disconnectModalPending = true;
                    maybeShowDisconnectModal(); // 即遷移せず、OKで遷移する
                }
            }, DISCONNECT_LIMIT_MS);
        }
    }
    window.addEventListener("pagehide", () => {
        if (disconnectTimer !== null) {
            clearTimeout(disconnectTimer);
            disconnectTimer = null;
        }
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
    // キャラクタ名は単独で出さず、所属グループ名のピル付きチップで表示する
    // （全表示箇所で共通）。ピルの中身はキャラクタ名ではなくグループ名。
    // グループ名は表示幅12単位（全角=2、半角=1）までは全文字、それより
    // 長い名前は中ほどを省略して先頭7単位…末尾5単位を出す
    // （GroupA/Bのように末尾で区別する命名でも区別文字が残るため）。
    // 所属グループが引けない場合（未所属・戦闘にいない名前）は「未所属」。
    function charWidth(ch) {
        return /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]/.test(ch) ? 2 : 1;
    }
    function abbrevName(name) {
        const chars = [...String(name ?? "")];
        if (!chars.length) return "?";
        const width = chars.reduce((sum, ch) => sum + charWidth(ch), 0);
        if (width <= 12) return chars.join("");
        let head = "", headWidth = 0;
        for (const ch of chars) {
            if (headWidth + charWidth(ch) > 7) break;
            head += ch; headWidth += charWidth(ch);
        }
        let tail = "", tailWidth = 0;
        for (let i = chars.length - 1; i >= 0; i--) {
            if (tailWidth + charWidth(chars[i]) > 5) break;
            tail = chars[i] + tail; tailWidth += charWidth(chars[i]);
        }
        return `${head}…${tail}`;
    }
    // キャラクタの所属グループ名。引けなければ null（表示側で「未所属」）。
    function groupNameOf(character) {
        if (!character || character.groupId === null || character.groupId === undefined) return null;
        const g = state.groups.find((x) => x.id === character.groupId);
        return g ? g.name : null;
    }
    function groupNameByCharId(id) {
        return groupNameOf(state.characters.find((x) => x.id === id));
    }
    function groupNameByCharName(name) {
        return groupNameOf(state.characters.find((x) => x.name === name));
    }
    // テキスト形式の表示（術者プルダウン・aria-label等、チップを置けない場所）。
    // 「グループ名.キャラクタ名」、所属が引けなければ「未所属.キャラクタ名」。
    function charLabel(character) {
        if (!character) return "";
        return `${groupNameOf(character) || "未所属"}.${character.name}`;
    }
    function charLabelById(id) {
        const c = state.characters.find((x) => x.id === id);
        return c ? charLabel(c) : `#${id}`;
    }
    // タイムラインと付与モーダルのキャラクタ並びは、グループ名→キャラクタ名の
    // 昇順（ja照合、数字は数値として比較するのでGroup2 < Group10）。
    // 所属グループが引けないキャラクタは末尾。同点は元の順序を保つ（安定）。
    // サーバー状態の配列は書き換えず、コピーをソートする。
    function compareByGroupThenName(aGroup, aName, bGroup, bName) {
        if ((aGroup === null) !== (bGroup === null)) return aGroup === null ? 1 : -1;
        if (aGroup !== null) {
            const byGroup = String(aGroup).localeCompare(String(bGroup), "ja", { numeric: true });
            if (byGroup) return byGroup;
        }
        return String(aName ?? "").localeCompare(String(bName ?? ""), "ja", { numeric: true });
    }
    function sortedCharacters() {
        return state.characters
            .map((c, i) => ({ c, i }))
            .sort((a, b) => compareByGroupThenName(groupNameOf(a.c), a.c.name, groupNameOf(b.c), b.c.name) || a.i - b.i)
            .map((x) => x.c);
    }
    function charChip(name, groupName) {
        const n = String(name ?? "");
        return `<span class="buff-member"><span class="buff-avatar" aria-hidden="true">${esc(abbrevName(groupName || "未所属"))}</span><span class="buff-member-name">${esc(n)}</span></span>`;
    }
    function charChipEl(name, groupName) {
        const n = String(name ?? "");
        const chip = document.createElement("span");
        chip.className = "buff-member";
        const avatar = document.createElement("span");
        avatar.className = "buff-avatar";
        avatar.setAttribute("aria-hidden", "true");
        avatar.textContent = abbrevName(groupName || "未所属");
        const label = document.createElement("span");
        label.className = "buff-member-name";
        label.textContent = n; // ユーザー入力はtextContentで入れる
        chip.append(avatar, label);
        return chip;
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
        cancelMessageTimers(); // 表示中・フェード中でも新しい通知でタイマーを仕切り直す
        // 通知はモーダル表示中も含め、常に画面最上部のポップアップ（buff-toast）で出す
        const el = $("message");
        el.className = `alert alert-${kind || "info"} buff-toast`;
        el.textContent = text;
        messageTimer = setTimeout(() => {
            messageTimer = null;
            el.classList.add("buff-message-fading");
            messageFadeTimer = setTimeout(() => {
                messageFadeTimer = null;
                el.className = "alert buff-toast d-none";
                el.textContent = "";
            }, MESSAGE_FADE_MS);
        }, MESSAGE_SHOW_MS);
    }
    function clearMessage() {
        cancelMessageTimers();
        const el = $("message");
        el.className = "alert buff-toast d-none";
        el.textContent = "";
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
            const msg = pick(data, "errorMessage", "ErrorMessage", "message") || "エラーが発生しました。";
            const code = pick(data, "errorCode", "ErrorCode"); // 判定用に保持するだけで表示しない
            const err = new Error(msg);
            err.status = res.status;
            err.code = code;
            throw err;
        }
        if (res.status === 204) return { unchanged: true }; // revision一致（本文なし）
        return data;
    }

    // 更新系API共通: 保存済みrevisionを付けて送る。revisionはフロントで加算せず、
    // サーバーから受け取った値だけを保存する（本文にあれば保存し、無ければ直後の
    // refreshで保存値を渡して取得し直し、新しいrevisionへ同期する）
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
            saveRevisionFrom(result); // 本文にrevisionが無ければ保存値は据え置き、refreshで同期する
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


    // 画面内確認モーダル（剥奪・プリセット全削除共通）。文言は従来の
    // ブラウザ標準ダイアログと同じ。キャンセル・背景クリック・Escでは
    // 何もせず閉じ、確認ボタンを押したときだけ true を返す。
    // 付与モーダルより上（z-index 1055）、通知ポップアップ（1060）より下。
    let confirmResolve = null; // 表示中の確認の解決関数（多重表示・二重送信防止）
    let confirmOpener = null;  // 閉じたときにフォーカスを戻す要素
    function showConfirm(message, confirmLabel) {
        return new Promise((resolve) => {
            if (confirmResolve) { resolve(false); return; } // 表示中は重ねない
            confirmResolve = resolve;
            confirmOpener = document.activeElement;
            $("confirmModalTitle").textContent = message; // 効果名等はtextContentで入れる
            const okBtn = $("confirmOkBtn");
            okBtn.textContent = confirmLabel;
            okBtn.disabled = false;
            $("confirmCancelBtn").disabled = false;
            $("confirmModal").classList.remove("d-none");
            document.body.classList.add("buff-modal-open");
            $("confirmCancelBtn").focus(); // 破壊的操作なので初期フォーカスはキャンセル側
        });
    }
    function settleConfirm(result) {
        if (!confirmResolve) return; // 二重クリック等で二度解決しない
        const resolve = confirmResolve;
        confirmResolve = null;
        $("confirmOkBtn").disabled = true;
        $("confirmCancelBtn").disabled = true;
        $("confirmModal").classList.add("d-none");
        if (!grantModalOpen()
                && $("pollingExpiredModal").classList.contains("d-none")
                && $("disconnectModal").classList.contains("d-none")) {
            document.body.classList.remove("buff-modal-open");
        }
        if (confirmOpener && !confirmOpener.disabled && document.contains(confirmOpener)
                && typeof confirmOpener.focus === "function") {
            confirmOpener.focus();
        }
        confirmOpener = null;
        resolve(result);
        // 確認表示中に待っていた期限・切断モーダルがあれば出す
        maybeShowDisconnectModal();
        maybeShowPollingExpiredModal();
    }
    $("confirmOkBtn").addEventListener("click", () => settleConfirm(true));
    $("confirmCancelBtn").addEventListener("click", () => settleConfirm(false));
    $("confirmModal").addEventListener("click", (ev) => {
        if (ev.target === $("confirmModal")) settleConfirm(false); // 背景クリックでキャンセル
    });
    $("confirmModal").addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation(); // 下の付与モーダルまで閉じない
            settleConfirm(false);
            return;
        }
        if (ev.key !== "Tab") return;
        ev.stopPropagation();
        const focusables = [$("confirmCancelBtn"), $("confirmOkBtn")].filter((b) => !b.disabled);
        if (!focusables.length) return;
        const first = focusables[0], last = focusables[focusables.length - 1];
        if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
        else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
    });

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
        return `${e.name ?? ""}。対象: ${charLabelById(e.targetId)}、術者: ${charLabelById(e.casterId)}、${effectRemainingLabel(e)}。${desc || "説明なし"}`;
    }
    function fieldSummary(e) {
        const desc = (e.description ?? "").trim();
        return `${e.name ?? ""}。術者: ${charLabelById(e.casterId)}、中心 (${e.centerX}, ${e.centerY})、半径${e.radius}m、${effectRemainingLabel(e)}。${desc || "説明なし"}`;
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
        // キャラクタ名は所属グループ名ピル付きチップで出す
        const metaText = (t) => {
            const s = document.createElement("span");
            s.textContent = t;
            return s;
        };
        if (isField) {
            meta.append(metaText("術者:"), charChipEl(charName(e.casterId), groupNameByCharId(e.casterId)),
                metaText(`/ 中心 (${e.centerX}, ${e.centerY}) / 半径${e.radius}m / ${effectRemainingLabel(e)}`));
        } else {
            meta.append(metaText("対象:"), charChipEl(charName(e.targetId), groupNameByCharId(e.targetId)),
                metaText("/ 術者:"), charChipEl(charName(e.casterId), groupNameByCharId(e.casterId)),
                metaText(`/ ${effectRemainingLabel(e)}`));
        }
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
            container.addEventListener("click", async (ev) => {
                const el = targetOf(ev);
                if (!el) return;
                const removeBtn = ev.target.closest ? ev.target.closest(".buff-bar-remove, .buff-field-remove") : null;
                if (removeBtn) {
                    const isField = el.dataset.fieldIdx !== undefined;
                    const e = isField ? state.fieldEffects[Number(el.dataset.fieldIdx)]
                                      : state.effects[Number(el.dataset.effectIdx)];
                    hideEffectTooltip();
                    if (!e || e.id === undefined || e.id === null) return;
                    if (!await showConfirm(`「${e.name ?? ""}」を剥奪しますか？`, "剥奪する")) return;
                    if (isField) update("DELETE", `battles/${battleId()}/field-effects/${e.id}`, undefined, "フィールド効果を剥奪しました。");
                    else update("DELETE", `battles/${battleId()}/effects/${e.id}`, undefined, "効果を剥奪しました。");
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
        ])]
            .map((id, i) => ({ id, i }))
            .sort((a, b) => compareByGroupThenName(
                groupNameByCharId(a.id), charName(a.id),
                groupNameByCharId(b.id), charName(b.id)) || a.i - b.i)
            .map((x) => x.id);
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
                const label = `<span class="buff-bar-effect">${esc(e.name)}</span><span>（術者:</span>${charChip(charName(e.casterId), groupNameByCharId(e.casterId))}<span>）</span>`;
                // マウスオーバーで説明ツールチップ（委任ハンドラが data-effect-idx で引く）
                const attrs = `tabindex="0" data-effect-idx="${effects.indexOf(e)}" aria-label="${esc(effectSummary(e))}"`;
                // 右端の×で剥奪（確認あり）。切断中は無効化する
                const removeBtn = `<button type="button" class="buff-bar-remove" aria-label="${esc(e.name)}を剥奪" title="剥奪"${state.connected ? "" : " disabled"}>×</button>`;
                if (e.remainingKnown === false) {
                    return `<div class="buff-bar buff-bar-unknown" ${attrs}><span class="buff-bar-label">${label}<span>残り不明</span></span>${removeBtn}</div>`;
                }
                if (e.remainingTurns === null || e.remainingTurns === undefined) {
                    return `<div class="buff-bar buff-bar-permanent" ${attrs}><span class="buff-bar-label">${label}<span>∞ 永続</span></span>${removeBtn}</div>`;
                }
                const t = e.remainingTurns;
                const cls = t <= 1 ? " buff-bar-soon" : t === 2 ? " buff-bar-warn" : "";
                const width = Math.min(t, horizon) / horizon * 100;
                const clipped = t > horizon ? " »" : "";
                return `<div class="buff-bar${cls}" style="width:${width}%" ${attrs}><span class="buff-bar-label">${label}<span>残り${t}ターン${clipped}</span></span>${removeBtn}</div>`;
            }).join("") : `<div class="buff-chart-empty">効果なし</div>`;
            return `<div class="buff-chart-row"><div class="buff-chart-name">${charChip(charName(targetId), groupNameByCharId(targetId))}</div>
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
            const hasActing = state.groups.some((g) => g.status === 1);
            const cards = state.groups.map((g) => {
                const members = state.characters.filter((c) => c.groupId === g.id);
                const chips = members.length ? members.map((c) => charChip(c.name, g.name)).join("")
                    : `<span class="buff-member buff-member-none">メンバー不明</span>`;
                const meta = {
                    0: { cls: "waiting", icon: "○", action: "▶ 手番開始" },
                    1: { cls: "active", icon: "▶", action: "■ 手番終了" },
                    2: { cls: "done", icon: "✓", action: "✓ 行動済" }
                }[g.status] || { cls: "waiting", icon: "?", action: "手番切替" };
                // 他のグループが手番中の間は、手番開始できない（手番中のグループの終了だけ可能）
                const locked = hasActing && g.status === 0;
                const clickable = g.status === 1 || (g.status === 0 && !hasActing);
                return `<button type="button" class="buff-group-card buff-group-${meta.cls}${locked ? " buff-group-locked" : ""}" data-group="${g.id}"
                        aria-pressed="${g.status === 1}" ${clickable ? "" : "disabled"}${locked ? ` aria-disabled="true"` : ""}
                        aria-label="${esc(g.name)} ${STATUS_LABEL[g.status] || g.status}${clickable ? `。押すと${g.status === 0 ? "手番開始" : "手番終了"}` : locked ? "。他のグループが手番中のため開始できません" : ""}"
                        title="${clickable ? meta.action : locked ? "他のグループが手番中のため開始できません" : "行動済（ラウンド更新でリセット）"}">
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
                b.addEventListener("click", () => {
                    // 表示上の無効化に加え、送信前にも同期済み状態で判定する
                    const group = state.groups.find((g) => String(g.id) === b.dataset.group);
                    if (!group || group.status === 2) return;
                    if (group.status === 0 && state.groups.some((g) => g.status === 1)) return;
                    update("PATCH", `battles/${battleId()}/groups/${b.dataset.group}/status`, {}, "手番を更新しました。");
                }));
        }

        // 術者・対象の選択肢（取得済みキャラクタから選ぶ）。
        // 術者は未選択（空欄）も選べるよう空の選択肢を先頭に置き、
        // ポーリング再描画でも未選択のまま保持する（プリセットの空欄保存用）。
        for (const selId of ["effectCaster", "fieldCaster"]) {
            const sel = $(selId);
            const prev = sel.value;
            sel.innerHTML = `<option value="">（未選択）</option>`
                + sortedCharacters().map((c) =>
                    `<option value="${c.id}">${esc(charLabel(c))}</option>`).join("");
            sel.value = prev;
        }
        const targets = $("effectTargets");
        const checked = new Set([...targets.querySelectorAll("input:checked")].map((i) => i.value));
        targets.innerHTML = sortedCharacters().map((c) =>
            `<label class="form-check"><input type="checkbox" class="form-check-input" value="${c.id}" ${checked.has(String(c.id)) ? "checked" : ""}>${charChip(c.name, groupNameOf(c))}</label>`).join("");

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
                            <span class="buff-chip buff-chip-caster">術者 ${charChip(charName(e.casterId), groupNameByCharId(e.casterId))}</span>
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
    }

    // 保存済みrevisionを渡して取得する（一致すれば204で保持状態のまま、不一致なら全状態が返る）
    async function refresh(forceFull) {
        try {
            const query = !forceFull && state.revision !== null ? `?revision=${state.revision}` : "";
            const data = await api("GET", `battles/${battleId()}${query}`);
            if (!(data && data.unchanged)) {
                normalize(data);
            }
            setConnected(true);
        } catch {
            setConnected(false);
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
    function setupGrantModal(modalId, openBtnId, closeAttr, focusId, onOpen) {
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
            // 通知ポップアップはモーダルを閉じてもそのままフェードさせる
            openBtn.focus();
            // 付与モーダル表示中に期限・切断モーダルが待っていたら、閉じた後に出す
            maybeShowDisconnectModal();
            maybeShowPollingExpiredModal();
        }
        openBtn.addEventListener("click", open);
        modal.querySelectorAll(`[${closeAttr}]`).forEach((b) => b.addEventListener("click", close));
        modal.addEventListener("click", (ev) => {
            if (ev.target === modal) close(); // 背景クリックで閉じる
        });
        document.addEventListener("keydown", (ev) => {
            if (modal.classList.contains("d-none")) return;
            if (!$("confirmModal").classList.contains("d-none")) return; // 確認モーダルが上にある間は触らない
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
        "effectGrantModal", "effectGrantOpenBtn", "data-effect-modal-close", "effectCaster",
        () => renderPresets("effect"));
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
        "fieldGrantModal", "fieldGrantOpenBtn", "data-field-modal-close", "fieldCaster",
        () => { updateFieldPreview(); renderPresets("field"); });

    // ---- 効果付与プリセット（localStorage） ----
    // キャラ効果とフィールド効果で別一覧。プリセット名は必須で、同名でも
    // 上書きせずIDで区別して別個に保存する（並びは保存した順、編集は無し）。
    // 術者・対象は {groupName, name}（所属グループ名＋キャラクタ名）で保存し、
    // 呼び出し時はグループ名とキャラクタ名が一致するキャラクタへ優先して
    // 当てる（同名キャラクタが別グループにいても区別できる）。一致が無ければ
    // 同名キャラクタへ、それも無ければ未選択にする。旧形式（casterName /
    // targetNames の名前のみ）も読み込め、その場合は同名で当てる。
    // 空欄項目は空欄のまま保存し、呼び出し時に空欄で上書きする。呼び出しは
    // モーダルへ値を入れるだけで送信しない（決定を押して初めて付与する）。
    const PRESET_STORAGE_KEYS = {
        effect: "trpg-buff-presets:v1:effect",
        field: "trpg-buff-presets:v1:field"
    };
    function loadPresets(kind) {
        try {
            const raw = window.localStorage.getItem(PRESET_STORAGE_KEYS[kind]);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return [];
            return parsed.filter((p) => p && typeof p === "object"
                && typeof p.presetName === "string" && p.presetName !== "");
        } catch {
            return []; // localStorage不可・壊れたJSONでも付与自体は止めない
        }
    }
    function storePresets(kind, presets) {
        try {
            window.localStorage.setItem(PRESET_STORAGE_KEYS[kind], JSON.stringify(presets));
            return true;
        } catch {
            showMessage("プリセットを保存できませんでした。ブラウザの保存領域を確認してください。", "danger");
            return false;
        }
    }
    function newPresetId(presets) {
        let id;
        do {
            id = `p${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        } while (presets.some((p) => p.id === id));
        return id;
    }
    // プリセット内のキャラクタ参照。groupName は所属グループ名（未所属なら
    // null）、旧形式（名前のみ）では undefined（不明）として区別する。
    function charRefOf(character) {
        return character ? { groupName: groupNameOf(character), name: character.name } : null;
    }
    function normalizeCharRef(value, legacyName) {
        if (value && typeof value === "object" && typeof value.name === "string" && value.name !== "") {
            return {
                groupName: typeof value.groupName === "string" ? value.groupName : null,
                name: value.name
            };
        }
        if (typeof legacyName === "string" && legacyName !== "") {
            return { groupName: undefined, name: legacyName };
        }
        return null;
    }
    function presetCasterRef(p) { return normalizeCharRef(p.caster, p.casterName); }
    function presetTargetRefs(p) {
        if (Array.isArray(p.targets)) {
            return p.targets.map((t) => normalizeCharRef(t)).filter(Boolean);
        }
        return (Array.isArray(p.targetNames) ? p.targetNames : [])
            .map((n) => normalizeCharRef(null, n)).filter(Boolean);
    }
    // 参照から現在の戦闘のキャラクタを引く。グループ名が分かっていれば
    // グループ名＋キャラクタ名の一致を優先し、無ければ同名へ当てる。
    function findCharacterByRef(ref) {
        if (!ref) return null;
        const sorted = sortedCharacters();
        if (ref.groupName !== undefined) {
            const exact = sorted.find((c) => c.name === ref.name
                && (groupNameOf(c) ?? null) === ref.groupName);
            if (exact) return exact;
        }
        return sorted.find((c) => c.name === ref.name) ?? null;
    }
    function casterRef(selId) {
        return charRefOf(state.characters.find((x) => String(x.id) === $(selId).value));
    }
    function setCasterByRef(selId, ref) {
        const c = findCharacterByRef(ref);
        $(selId).value = c ? String(c.id) : "";
    }
    function collectEffectPreset(presetName) {
        const checkedIds = new Set([...$("effectTargets").querySelectorAll("input:checked")].map((i) => i.value));
        const caster = casterRef("effectCaster");
        const targets = sortedCharacters()
            .filter((c) => checkedIds.has(String(c.id))).map(charRefOf);
        return {
            presetName,
            caster,
            casterName: caster ? caster.name : "",
            targets,
            targetNames: targets.map((t) => t.name),
            name: $("effectName").value,
            description: $("effectDescription").value,
            turns: $("effectTurns").value,
            permanent: $("effectPermanent").checked
        };
    }
    function collectFieldPreset(presetName) {
        const caster = casterRef("fieldCaster");
        return {
            presetName,
            caster,
            casterName: caster ? caster.name : "",
            centerX: $("fieldCenterX").value,
            centerY: $("fieldCenterY").value,
            radius: $("fieldRadius").value,
            name: $("fieldName").value,
            description: $("fieldDescription").value,
            turns: $("fieldTurns").value,
            permanent: $("fieldPermanent").checked
        };
    }
    function applyEffectPreset(p) {
        setCasterByRef("effectCaster", presetCasterRef(p));
        const targetIds = new Set(presetTargetRefs(p)
            .map((ref) => findCharacterByRef(ref))
            .filter(Boolean).map((c) => String(c.id)));
        $("effectTargets").querySelectorAll("input[type='checkbox']").forEach((input) => {
            input.checked = targetIds.has(input.value);
        });
        $("effectName").value = p.name ?? "";
        $("effectDescription").value = p.description ?? "";
        $("effectTurns").value = p.turns ?? "";
        $("effectPermanent").checked = !!p.permanent;
    }
    function applyFieldPreset(p) {
        setCasterByRef("fieldCaster", presetCasterRef(p));
        $("fieldCenterX").value = p.centerX ?? "";
        $("fieldCenterY").value = p.centerY ?? "";
        $("fieldRadius").value = p.radius ?? "";
        $("fieldName").value = p.name ?? "";
        $("fieldDescription").value = p.description ?? "";
        $("fieldTurns").value = p.turns ?? "";
        $("fieldPermanent").checked = !!p.permanent;
        updateFieldPreview(); // 半径プレビューと永続時のターン数無効化を追従させる
    }
    // 入力欄クリア（両付与モーダル共通の考え方）: 付与フォームの入力だけを
    // 空欄の初期状態へ戻す。プリセット名の入力と保存済みプリセットは消さない。
    // 継続ターン数も既定値へは戻さず空欄にする（プリセットの空欄保存と同じ扱い）。
    function clearEffectForm() {
        $("effectCaster").value = "";
        $("effectTargets").querySelectorAll("input[type='checkbox']").forEach((input) => {
            input.checked = false;
        });
        $("effectName").value = "";
        $("effectDescription").value = "";
        $("effectTurns").value = "";
        $("effectPermanent").checked = false;
        $("effectCaster").focus();
    }
    function clearFieldForm() {
        $("fieldCaster").value = "";
        $("fieldName").value = "";
        $("fieldDescription").value = "";
        $("fieldCenterX").value = "";
        $("fieldCenterY").value = "";
        $("fieldRadius").value = "";
        $("fieldTurns").value = "";
        $("fieldPermanent").checked = false;
        updateFieldPreview(); // プレビュー円・ラベルとターン数入力の有効化を追従させる
        $("fieldCaster").focus();
    }
    $("effectClearBtn").addEventListener("click", clearEffectForm);
    $("fieldClearBtn").addEventListener("click", clearFieldForm);
    // プリセット要約。キャラクタ名は所属グループ名ピル付きチップで出す。
    // ピルは保存されたグループ名（旧形式は現在の戦闘から引く。引けなければ「未所属」）。
    function presetRefChip(ref) {
        return charChipEl(ref.name,
            ref.groupName !== undefined ? ref.groupName : groupNameByCharName(ref.name));
    }
    function appendPresetSummary(el, kind, p) {
        const parts = [];
        const text = (t) => {
            const s = document.createElement("span");
            s.textContent = t;
            return s;
        };
        if (p.name) parts.push(text(p.name));
        const casterRefSaved = presetCasterRef(p);
        if (casterRefSaved) parts.push(text("術者"), presetRefChip(casterRefSaved));
        const targetRefs = kind === "effect" ? presetTargetRefs(p) : [];
        if (targetRefs.length) {
            parts.push(text("対象"), ...targetRefs.map(presetRefChip));
        }
        if (kind === "field" && (p.centerX !== "" && p.centerX != null || p.centerY !== "" && p.centerY != null)) {
            parts.push(text(`中心 (${p.centerX ?? ""}, ${p.centerY ?? ""})`));
        }
        if (kind === "field" && p.radius !== "" && p.radius != null) parts.push(text(`半径 ${p.radius}m`));
        parts.push(text(p.permanent ? "永続" : p.turns !== "" && p.turns != null ? `${p.turns}ターン` : "継続未設定"));
        parts.forEach((part, i) => {
            if (i) el.appendChild(text("/"));
            el.appendChild(part);
        });
    }
    function renderPresets(kind) {
        const list = $(kind === "effect" ? "effectPresetList" : "fieldPresetList");
        const presets = loadPresets(kind);
        list.textContent = "";
        if (!presets.length) {
            const empty = document.createElement("p");
            empty.className = "buff-preset-empty";
            empty.textContent = "保存済みプリセットはありません";
            list.appendChild(empty);
        }
        for (const p of presets) {
            const card = document.createElement("div");
            card.className = `buff-preset-card buff-preset-card-${kind}`;
            const main = document.createElement("button");
            main.type = "button";
            main.className = "buff-preset-main";
            main.title = "モーダルへ読み込む（送信はしない）";
            const title = document.createElement("span");
            title.className = "buff-preset-name";
            title.textContent = p.presetName; // ユーザー入力はtextContentで入れる
            const summary = document.createElement("span");
            summary.className = "buff-preset-summary";
            appendPresetSummary(summary, kind, p);
            main.append(title, summary);
            main.addEventListener("click", () => {
                if (kind === "effect") applyEffectPreset(p); else applyFieldPreset(p);
                showMessage(`プリセット「${p.presetName}」を読み込みました。内容を確認して決定してください。`, "success");
            });
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "buff-preset-remove";
            remove.textContent = "×";
            remove.title = "このプリセットを削除";
            remove.setAttribute("aria-label", `プリセット「${p.presetName}」を削除`);
            remove.addEventListener("click", (ev) => {
                ev.stopPropagation(); // 削除で呼び出しを発火させない
                const rest = loadPresets(kind).filter((x) => x.id !== p.id);
                if (storePresets(kind, rest)) renderPresets(kind);
            });
            card.append(main, remove);
            list.appendChild(card);
        }
        $(kind === "effect" ? "effectPresetClearBtn" : "fieldPresetClearBtn").disabled = !presets.length;
        $(kind === "effect" ? "effectPresetDownloadBtn" : "fieldPresetDownloadBtn").disabled = !presets.length;
    }
    // プリセットのJSONダウンロード／アップロード。キャラ効果とフィールド効果は
    // 別ファイルで、種類（kind）をファイル内にも書いて取り違えを弾く。
    // アップロードは既存を消さず末尾へ追加し、IDは振り直す（同名も別個）。
    const PRESET_EXPORT_FILES = {
        effect: "trpg-character-presets.json",
        field: "trpg-field-presets.json"
    };
    function downloadPresets(kind) {
        const presets = loadPresets(kind);
        if (!presets.length) {
            showMessage("ダウンロードできるプリセットがありません。", "warning");
            return;
        }
        const data = {
            type: "trpg-buff-presets",
            kind,
            version: 1,
            presets: presets.map(({ id, ...rest }) => rest) // IDは端末内だけのものなので含めない
        };
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = PRESET_EXPORT_FILES[kind];
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showMessage(`プリセット${presets.length}件をダウンロードしました。`, "success");
    }
    // アップロードされた1件を検証して保存形式へ整える。形が合わなければ null。
    // 旧形式（casterName / targetNames の名前のみ）も受け付ける。
    function sanitizeImportedPreset(kind, p) {
        if (!p || typeof p !== "object" || Array.isArray(p)) return null;
        if (typeof p.presetName !== "string" || p.presetName.trim() === "") return null;
        // もう一方の種類の項目を持つものは取り違えとして弾く
        if (kind === "effect" && ("centerX" in p || "centerY" in p || "radius" in p)) return null;
        if (kind === "field" && ("targets" in p || "targetNames" in p)) return null;
        const str = (v) => typeof v === "string" ? v
            : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
        const caster = normalizeCharRef(p.caster, p.casterName);
        const base = {
            presetName: p.presetName,
            caster,
            casterName: caster ? caster.name : "",
            name: str(p.name),
            description: str(p.description),
            turns: str(p.turns),
            permanent: !!p.permanent
        };
        if (kind === "effect") {
            const targets = presetTargetRefs(p);
            return { ...base, targets, targetNames: targets.map((t) => t.name) };
        }
        return { ...base, centerX: str(p.centerX), centerY: str(p.centerY), radius: str(p.radius) };
    }
    // ファイル内容を検証する。合わなければ null（何も変更しない）。
    // 書き出した封筒形式のほか、プリセット配列だけのJSONも受け付ける。
    function parseImportedPresets(kind, text) {
        let parsed;
        try { parsed = JSON.parse(text); } catch { return null; }
        let list = null;
        if (Array.isArray(parsed)) {
            list = parsed;
        } else if (parsed && typeof parsed === "object"
            && parsed.type === "trpg-buff-presets" && Array.isArray(parsed.presets)) {
            if (parsed.kind !== kind) return null; // キャラ用とフィールド用の取り違え
            list = parsed.presets;
        }
        if (!list || !list.length) return null;
        const sanitized = list.map((p) => sanitizeImportedPreset(kind, p));
        return sanitized.every(Boolean) ? sanitized : null;
    }
    async function uploadPresets(kind, file) {
        const imported = parseImportedPresets(kind, await file.text());
        if (!imported) {
            showMessage(kind === "effect"
                ? "キャラ効果プリセットのJSONとして読み込めませんでした。ファイルを確認してください。"
                : "フィールド効果プリセットのJSONとして読み込めませんでした。ファイルを確認してください。",
                "warning");
            return;
        }
        const presets = loadPresets(kind);
        for (const preset of imported) {
            preset.id = newPresetId(presets);
            presets.push(preset); // 既存は消さず末尾へ追加
        }
        if (!storePresets(kind, presets)) return;
        renderPresets(kind);
        showMessage(`プリセット${imported.length}件を追加しました。`, "success");
    }
    function setupPresets(kind) {
        const nameInput = $(kind === "effect" ? "effectPresetName" : "fieldPresetName");
        $(kind === "effect" ? "effectPresetSaveBtn" : "fieldPresetSaveBtn")
            .addEventListener("click", () => {
                const presetName = nameInput.value.trim();
                if (!presetName) {
                    showMessage("プリセット名を入力してください。", "warning");
                    nameInput.focus();
                    return;
                }
                const presets = loadPresets(kind);
                const preset = kind === "effect"
                    ? collectEffectPreset(presetName) : collectFieldPreset(presetName);
                preset.id = newPresetId(presets);
                presets.push(preset); // 同名でも上書きせず末尾へ追加（保存した順）
                if (!storePresets(kind, presets)) return;
                nameInput.value = "";
                renderPresets(kind);
                showMessage(`プリセット「${presetName}」を保存しました。`, "success");
            });
        nameInput.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") {
                ev.preventDefault(); // 付与フォームの送信にしない
                $(kind === "effect" ? "effectPresetSaveBtn" : "fieldPresetSaveBtn").click();
            }
        });
        $(kind === "effect" ? "effectPresetClearBtn" : "fieldPresetClearBtn")
            .addEventListener("click", async () => {
                if (!loadPresets(kind).length) return;
                if (!await showConfirm("保存済みプリセットを全て削除しますか？", "全削除する")) return;
                if (storePresets(kind, [])) {
                    renderPresets(kind); // 全削除ボタンは無効化されるので名前入力へフォーカスを移す
                    nameInput.focus();
                }
            });
        $(kind === "effect" ? "effectPresetDownloadBtn" : "fieldPresetDownloadBtn")
            .addEventListener("click", () => downloadPresets(kind));
        const fileInput = $(kind === "effect" ? "effectPresetFile" : "fieldPresetFile");
        $(kind === "effect" ? "effectPresetUploadBtn" : "fieldPresetUploadBtn")
            .addEventListener("click", () => fileInput.click());
        fileInput.addEventListener("change", async () => {
            const file = fileInput.files && fileInput.files[0];
            fileInput.value = ""; // 同じファイルを続けて選んでも発火させる
            if (file) await uploadPresets(kind, file);
        });
        renderPresets(kind);
    }
    setupPresets("effect");
    setupPresets("field");

    $("effectForm").addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const targetIds = [...$("effectTargets").querySelectorAll("input:checked")].map((i) => parseInt(i.value, 10));
        if (!casterId("effectCaster")) { showMessage("術者を選んでください。", "warning"); return; }
        if (!targetIds.length) { showMessage("対象を1人以上選んでください。", "warning"); return; }
        const body = {
            casterId: casterId("effectCaster"),
            targetIds,
            name: $("effectName").value.trim(),
            description: $("effectDescription").value.trim() || null,
            remainingTurns: turns("effectTurns", "effectPermanent")
        };
        // 成功したらモーダルを閉じる。失敗・競合・切断時は開いたまま通知を見せる
        if (await update("PUT", `battles/${battleId()}/effects`, body, "効果を付与しました。")) effectModalCtl.close();
    });

    $("fieldForm").addEventListener("submit", async (ev) => {
        ev.preventDefault();
        if (!casterId("fieldCaster")) { showMessage("術者を選んでください。", "warning"); return; }
        const ok = await update("POST", `battles/${battleId()}/field-effects`, {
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
    // 12時間経過モーダル。経過した時点で出す（非表示中でもDOM上は表示状態に
    // しておき、戻ってきたときに見える）。付与モーダルが開いている間は重ねず、
    // それが閉じた後に maybeShowPollingExpiredModal が出す。閉じる手段は
    // 再取得ボタンのみ（×・背景クリック・Escでは閉じない）。
    function grantModalOpen() {
        return !$("effectGrantModal").classList.contains("d-none")
            || !$("fieldGrantModal").classList.contains("d-none");
    }
    function maybeShowPollingExpiredModal() {
        if (!pollingExpired || grantModalOpen()) return;
        if (!$("confirmModal").classList.contains("d-none")) return; // 確認モーダル表示中は待つ
        if (!$("disconnectModal").classList.contains("d-none")) return; // 切断モーダルが先
        const modal = $("pollingExpiredModal");
        if (!modal.classList.contains("d-none")) return; // 既に表示中なら重ねない
        modal.classList.remove("d-none");
        document.body.classList.add("buff-modal-open");
        $("pollingExpiredRefetchBtn").focus();
    }
    function hidePollingExpiredModal() {
        const modal = $("pollingExpiredModal");
        if (modal.classList.contains("d-none")) return;
        modal.classList.add("d-none");
        if (!grantModalOpen()) document.body.classList.remove("buff-modal-open");
        if (document.activeElement === $("pollingExpiredRefetchBtn")) $("refreshBtn").focus();
    }
    // 切断モーダル。切断1分で表示待ちになり、付与・期限モーダルが開いている
    // 間は重ねず、それらが閉じた後に出す。閉じる手段はOK（戦闘一覧へ遷移）のみで、
    // ×・背景クリック・Escでは閉じない。表示した時点でポーリングを止めるので、
    // 表示中の接続回復は起こらない（遅延中に回復した場合は表示自体が取り消される）。
    function maybeShowDisconnectModal() {
        if (!disconnectModalPending || grantModalOpen()) return;
        if (!$("confirmModal").classList.contains("d-none")) return; // 確認モーダル表示中は待つ
        if (!$("pollingExpiredModal").classList.contains("d-none")) return; // 期限モーダル表示中は待つ
        const modal = $("disconnectModal");
        if (!modal.classList.contains("d-none")) return; // 既に表示中なら重ねない
        disconnectModalShown = true;
        if (pollingTimer !== null) { // 表示時点でポーリングを止める
            clearTimeout(pollingTimer);
            pollingTimer = null;
        }
        modal.classList.remove("d-none");
        document.body.classList.add("buff-modal-open");
        $("disconnectOkBtn").focus();
    }
    function hideDisconnectModal() {
        const modal = $("disconnectModal");
        if (modal.classList.contains("d-none")) return;
        modal.classList.add("d-none");
        if (!grantModalOpen()
                && $("pollingExpiredModal").classList.contains("d-none")) {
            document.body.classList.remove("buff-modal-open");
        }
    }
    // 再取得ボタン: 12時間のカウントをリセットして全取得する。経過後で
    // ポーリングが止まっていた場合も、完了後に予約して再開する（非表示中は
    // schedulePolling が弾き、再表示時に再開する）。予約は常に最大1つなので、
    // 通信中・連打でもポーリングのチェーンは増えない。
    async function manualRefresh() {
        resetPollingLifetime();
        hidePollingExpiredModal();
        try {
            await refresh(true); // 従来どおり保存revisionを渡さず全取得
        } finally {
            schedulePolling();
            maybeShowDisconnectModal(); // 失敗して切断モーダルが待っていたら出す
        }
    }
    $("refreshBtn").addEventListener("click", () => { void manualRefresh(); });
    $("pollingExpiredRefetchBtn").addEventListener("click", () => { void manualRefresh(); });
    $("disconnectOkBtn").addEventListener("click", () => {
        window.location.href = "/Trpg";
    });
    // 期限・切断モーダル表示中はTabでフォーカスを外へ逃がさない（ボタンは1つだけ）
    $("pollingExpiredModal").addEventListener("keydown", (ev) => {
        if (ev.key === "Tab") {
            ev.preventDefault();
            $("pollingExpiredRefetchBtn").focus();
        }
    });
    $("disconnectModal").addEventListener("keydown", (ev) => {
        if (ev.key === "Tab") {
            ev.preventDefault();
            $("disconnectOkBtn").focus();
        }
    });

    // ポーリング間隔は appsettings の Trpg:PollingIntervalSeconds（秒、既定2秒）。
    const pollingSeconds = Number(app.dataset.pollingIntervalSeconds);
    const pollingMs = (Number.isFinite(pollingSeconds) && pollingSeconds > 0
        ? Math.max(pollingSeconds, 0.5)
        : 2) * 1000;

    // 次回ポーリングを1回だけ予約する。非表示中・12時間経過後・切断モーダル
    // 表示後・通信中・既に予約済みのときは何もしないので、表示状態の切り替えを
    // 繰り返してもポーリングが多重実行・再開されない。
    function schedulePolling() {
        if (pollingTimer !== null || pollingInFlight) return;
        if (disconnectModalShown) return;
        if (expirePollingIfNeeded() || document.hidden) return;
        const remainingMs = POLLING_LIFETIME_MS - (Date.now() - pollingStartedAt);
        pollingTimer = setTimeout(() => {
            pollingTimer = null;
            void poll();
        }, Math.min(pollingMs, remainingMs));
    }

    // ポーリング1回分。通信中・非表示・12時間経過後・切断モーダル表示後は
    // 何もしない。
    // 完了後にだけ次回を予約する（間隔は取得完了から pollingMs）。
    // 通信中に非表示になっても、完了時の schedulePolling が非表示を見て
    // 次回を予約しない。再表示が通信中なら、その完了時に予約される。
    async function poll() {
        if (pollingInFlight) return;
        if (disconnectModalShown) return;
        if (expirePollingIfNeeded() || document.hidden) return;
        if (pollingTimer !== null) { // 即時実行が予約済みの次回に取って代わる
            clearTimeout(pollingTimer);
            pollingTimer = null;
        }
        pollingInFlight = true;
        try {
            await refresh();
        } finally {
            pollingInFlight = false;
            schedulePolling();
        }
    }

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            if (pollingTimer !== null) {
                clearTimeout(pollingTimer);
                pollingTimer = null;
            }
            cancelDisconnectTimer(); // 非表示中の経過で戦闘一覧へ遷移させない
        } else {
            void poll(); // 再表示で即時取得して再開（12時間経過後は poll 内で止まる）
        }
    });

    armPollingExpiryTimer();
    void poll(); // 初回取得。非表示で開かれた場合は再表示まで取得しない
})();
