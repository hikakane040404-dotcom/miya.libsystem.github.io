// CONFIG (GASのURL)
const GAS_API_URL = "https://script.google.com/macros/s/AKfycbw20V6S4AePIJDe8FtddGlA9FmLC29okGDjvlWue4TXiUrRw7oHKtksYC51XAAYli-t0w/exec";


// API Client (強化版: タイムアウト & キャンセル対応)
async function callGAS(command, data = {}, options = {}) {
    const timeoutMs = options.timeoutMs || 45000;
    const controller = new AbortController();
    let timedOut = false;
    let userAborted = false;

    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);

    const onExternalAbort = () => {
        userAborted = true;
        controller.abort();
    };
    if (options.signal) {
        if (options.signal.aborted) {
            clearTimeout(timer);
            return { success: false, code: 'ABORTED', message: '処理をキャンセルしました' };
        }
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
        console.log(`Sending command: ${command}`, data);
        const response = await fetch(GAS_API_URL, {
            method: 'POST',
            body: JSON.stringify({ command, data }),
            signal: controller.signal
        });

        if (!response.ok) {
            throw new Error(`HTTP Error: ${response.status}`);
        }

        const text = await response.text();
        let resData;
        try {
            resData = JSON.parse(text);
        } catch (parseErr) {
            console.error('Non-JSON response from GAS:', text.substring(0, 200));
            return { success: false, message: 'サーバーから予期しない応答が返りました。GASの最新デプロイを確認してください。' };
        }
        console.log(`Response received:`, resData);
        return resData || { success: false, message: "返信が空でした" };
    } catch (err) {
        if (userAborted) {
            return { success: false, code: 'ABORTED', message: '処理をキャンセルしました' };
        }
        if (timedOut || (err && err.name === 'AbortError')) {
            return { success: false, code: 'TIMEOUT', message: `サーバーからの応答がタイムアウトしました（${Math.round(timeoutMs / 1000)}秒）。時間をおいて再試行してください。` };
        }
        console.error("API Connection Error:", err);
        return { success: false, message: "通信エラーが発生しました: " + err.toString() };
    } finally {
        clearTimeout(timer);
        if (options.signal) {
            options.signal.removeEventListener('abort', onExternalAbort);
        }
    }
}

// ─── State ───
let me = null, books = [], curView = 'browse';
let qr = null, scanning = false, mqr = null;
let photoB64 = null;
let isbnDebounceTimer = null;
let copiesToAdd = 1;  // 蔵書数
let usersMap = {};    // uid → name マップ

let bulkQueue = [];

// キャッシュ設定
const CACHE_KEY = 'lib_data_cache';
const CACHE_TTL = 3 * 60 * 1000; // 3分間キャッシュ

// データをキャッシュに保存
function setCache(data) {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
        timestamp: Date.now(),
        data: data
    }));
}

// キャッシュからデータを取得
function getCache() {
    const cached = localStorage.getItem(CACHE_KEY);
    if (!cached) return null;
    const { timestamp, data } = JSON.parse(cached);
    if (Date.now() - timestamp > CACHE_TTL) return null; // 期限切れ
    return data;
}

// キャッシュを明示的にクリア（更新系操作の後）
function clearCache() {
    localStorage.removeItem(CACHE_KEY);
}

// ─── Init ───
window.addEventListener('DOMContentLoaded', async function () {
    const savedUser = localStorage.getItem('lib_user');
    if (savedUser) {
        try {
            me = JSON.parse(savedUser);
            // 自動ログイン時はスプラッシュを介して入る
            showAppWithSplash();
        } catch (e) {
            localStorage.removeItem('lib_user');
        }
    }

    document.getElementById('book-search').addEventListener('input', function (e) { renderBooks(e.target.value); });
    document.getElementById('book-form').addEventListener('submit', onFormSubmit);
    document.getElementById('bulk-modal').addEventListener('click', function (e) {
        if (e.target === this) closeBulkModal();
    });

    // 本棚写真登録モーダルの初期化（背景クリック・ドラッグ&ドロップ）
    const shelfModal = document.getElementById('shelf-modal');
    if (shelfModal) {
        shelfModal.addEventListener('click', function (e) {
            if (e.target === this) closeShelfModal();
        });
    }
    const dropzone = document.getElementById('shelf-dropzone');
    if (dropzone) {
        ['dragenter', 'dragover'].forEach(ev => {
            dropzone.addEventListener(ev, (e) => {
                e.preventDefault();
                e.stopPropagation();
                dropzone.classList.add('dragover');
            });
        });
        ['dragleave', 'drop'].forEach(ev => {
            dropzone.addEventListener(ev, (e) => {
                e.preventDefault();
                e.stopPropagation();
                dropzone.classList.remove('dragover');
            });
        });
        dropzone.addEventListener('drop', (e) => {
            const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
            if (file && ((file.type && file.type.startsWith('image/')) || /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(file.name || ''))) {
                loadShelfPhotoFile(file);
            }
        });
    }

    // ③ ISBN自動取得（デバウンス付き）─入力後1.2秒で自動実行
    const fIsbn = document.getElementById('f-isbn');
    if (fIsbn) {
        fIsbn.addEventListener('input', function () {
            clearTimeout(isbnDebounceTimer);
            const v = this.value.trim().replace(/[- ]/g, '');
            if (v.length >= 10) {
                const st = document.getElementById('isbn-status');
                if (st) st.textContent = '… 1.2秒後に自動取得';
                isbnDebounceTimer = setTimeout(() => {
                    console.log("[ISBN Auto] Triggering lookup for:", v);
                    lookupISBN();
                }, 1200);
            }
        });
    }
});

// 蔵書数カウント管理
function updateCopies(val) {
    const el = document.getElementById('copies-display');
    if (!el) return;
    copiesToAdd = Math.max(1, Math.min(20, (copiesToAdd || 1) + val));
    el.textContent = copiesToAdd;
}


function updateUIForUser() {
    if (!me) return;
    const uName = document.getElementById('u-name'); if (uName) uName.textContent = me.name;
    const uRole = document.getElementById('u-role');
    if (uRole) {
        uRole.textContent = me.role === 'admin' ? '管理者' : '学生';
        uRole.className = me.role === 'admin' ? 'role-admin' : 'role-student';
    }
    if (me.role === 'admin') {
        const dNav = document.getElementById('nav-admin');
        const mNav = document.getElementById('mn-admin');
        if (dNav) dNav.classList.remove('hidden');
        if (mNav) mNav.classList.remove('hidden');
    }
    updateProfile();
}

function toast(msg, dur) {
    const t = document.getElementById('toast');
    if (!t) return;
    t.textContent = msg; t.className = 'show';
    setTimeout(function () { t.className = ''; }, dur || 3000);
}

// ─── Auth ───
function switchTab(mode) {
    const isL = mode === 'login';
    document.getElementById('form-login').style.display = isL ? 'block' : 'none';
    document.getElementById('form-reg').style.display = isL ? 'none' : 'block';

    // クラスによる制御に切り替え
    const tabLogin = document.getElementById('tab-login');
    const tabReg = document.getElementById('tab-reg');
    if (isL) {
        tabLogin.classList.add('selected');
        tabReg.classList.remove('selected');
    } else {
        tabLogin.classList.remove('selected');
        tabReg.classList.add('selected');
    }
    document.getElementById('login-err').textContent = '';
}

/** 🎭 スプラッシュ画面を表示してアプリへ遷移 */
async function showAppWithSplash() {
    const splash = document.getElementById('splash-screen');
    const login = document.getElementById('login-screen');
    const app = document.getElementById('app-main');

    // 1. ログイン画面を消してスプラッシュを起動
    login.style.display = 'none';
    splash.classList.add('active');

    updateUIForUser();
    fetchData(true); // 裏側でデータ取得を開始（待機しない）

    // ロゴがフェードアウトを始める少し前（1.1s後）に、より長い時間をかけて浮かび上がらせる
    setTimeout(() => {
        app.classList.add('show-anim');
        const mobNav = document.querySelector('.mob-nav');
        if (mobNav) mobNav.classList.add('show-anim');
    }, 1100);

    // アニメーション完了（2.2s）に合わせてスプラッシュを物理的に削除
    setTimeout(() => {
        splash.classList.remove('active');
    }, 2200);
}

async function doLogin() {
    const id = document.getElementById('login-id').value.trim();
    const pw = document.getElementById('login-pass').value;
    const err = document.getElementById('login-err');
    if (!id || !pw) { err.innerHTML = '<span class="status-msg error">IDとパスワードを入力してください</span>'; return; }
    err.innerHTML = '<span class="status-msg loading"><i class="fas fa-circle-notch fa-spin"></i> 認証中</span>';

    const res = await callGAS("login", { id, password: pw });
    if (res && res.success) {
        me = res.user;
        localStorage.setItem('lib_user', JSON.stringify(me));
        showAppWithSplash();
    } else {
        const msg = (res && res.message) || "ログインに失敗しました";
        err.innerHTML = `<span class="status-msg error">${msg}</span>`;
    }
}

async function doLogout() {
    localStorage.removeItem('lib_user');
    window.location.reload();
}

async function doRegister() {
    const id = document.getElementById('reg-id').value.trim();
    const name = document.getElementById('reg-name').value.trim();
    const pw = document.getElementById('reg-pass').value;
    const pw2 = document.getElementById('reg-pass2').value;
    const err = document.getElementById('login-err');
    if (!id || !name || !pw) { err.innerHTML = '<span class="status-msg error">学籍番号・氏名・パスワードは必須です</span>'; return; }
    if (pw !== pw2) { err.innerHTML = '<span class="status-msg error">パスワードが一致しません</span>'; return; }

    err.innerHTML = '<span class="status-msg loading"><i class="fas fa-circle-notch fa-spin"></i> 登録中</span>';
    const res = await callGAS("registerUser", { id, name, password: pw });
    if (res && res.success) {
        toast('登録完了！ログインしてください');
        switchTab('login');
    } else {
        const msg = (res && res.message) || "登録に失敗しました";
        err.innerHTML = `<span class="status-msg error">${msg}</span>`;
    }
}

// ─── Profile ───
function updateProfile() {
    if (!me) return;
    const ne = document.getElementById('p-name'); if (ne) ne.textContent = me.name;
    const ie = document.getElementById('p-id'); if (ie) ie.textContent = 'ID: ' + (me.student_id || me.id);

    // マイページ側の役割表示
    const pRole = document.getElementById('p-role');
    if (pRole) {
        pRole.textContent = me.role === 'admin' ? '管理者' : '学生';
        pRole.className = me.role === 'admin' ? 'role-admin' : 'role-student';
    }
}

function openProfileEditModal() {
    if (!me) return;
    document.getElementById('prof-name').value = me.name || '';
    document.getElementById('prof-email').value = me.email || '';
    document.getElementById('prof-pass').value = '';
    const modal = document.getElementById('profile-modal');
    modal.style.display = 'flex';
    setTimeout(() => modal.classList.add('active'), 10);
}

function closeProfileModal() {
    const modal = document.getElementById('profile-modal');
    modal.classList.remove('active');
    setTimeout(() => modal.style.display = 'none', 300);
}

async function saveProfile() {
    const name = document.getElementById('prof-name').value.trim();
    const email = document.getElementById('prof-email').value.trim();
    const pass = document.getElementById('prof-pass').value;
    const btn = document.getElementById('prof-save-btn');

    if (!name) { toast("名前を入力してください"); return; }

    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 保存中...';

    const res = await callGAS("updateUserProfile", { id: me.id, name, email, password: pass });
    if (res && res.success) {
        me.name = name;
        if (email) me.email = email;
        localStorage.setItem('lib_user', JSON.stringify(me));
        updateUIForUser();
        toast("プロフィールを更新しました");
        closeProfileModal();
    } else {
        toast("エラー: " + (res.message || "不明なエラー"));
    }
    btn.disabled = false;
    btn.innerHTML = '変更を保存する';
}

async function confirmDeleteAccount() {
    if (!me) return;
    if (me.role === 'admin') {
        toast("管理者は直接削除できません。");
        return;
    }
    const ok = confirm("本当にアカウントを削除しますか？\nこの操作は取り消せません。");
    if (!ok) return;

    toast("アカウント削除中...");
    const res = await callGAS("deleteUserAccount", { uid: me.id });
    if (res && res.success) {
        toast("アカウントを削除しました");
        doLogout();
    } else {
        toast("エラー: " + (res.message || "削除に失敗しました"));
    }
}

// ─── Data ───
async function fetchData(bg) {
    if (!bg) {
        const lo = document.getElementById('loading-overlay');
        if (lo) lo.style.display = 'flex';
    }

    // キャッシュ確認（bg更新でない場合）
    if (!bg) {
        const cached = getCache();
        if (cached) {
            console.log("[Cache] Using cached data");
            applyData(cached.books, cached.users);
            const lo = document.getElementById('loading-overlay');
            if (lo) lo.style.display = 'none';
            // キャッシュは使うが、裏で最新情報を取得して同期する
            bg = true;
        }
    }

    // 書籍とユーザー情報を並行取得
    const [d, u] = await Promise.all([
        callGAS("getInitialData"),
        callGAS("getUsers")
    ]);

    if (d && d.success && u && u.success) {
        console.log("[Data] Fresh data received");
        setCache({ books: d.books, users: u.users });
        applyData(d.books, u.users, bg);
    } else {
        if (!bg) console.error("Data fetch failed", d, u);
        const lo = document.getElementById('loading-overlay');
        if (lo) lo.style.display = 'none';
    }
}

function applyData(rawBooks, rawUsers, isBg = false) {
    // ユーザーマップを構築（uid → name）
    usersMap = {};
    if (rawUsers) {
        rawUsers.forEach(usr => { usersMap[String(usr.id)] = usr.name; });
    }

    books = (rawBooks || []).sort(function (a, b) { return (parseInt(b.id) || 0) - (parseInt(a.id) || 0); });
    renderBooks();
    renderAdmin();
    renderMyBooks();
    renderBorrowStatus();

    if (!isBg) fetchHistory();

    const lo = document.getElementById('loading-overlay');
    if (lo) lo.style.display = 'none';

    if (books.length > 0) enrichData(books);
}

// ─── ④ 貸出状況（全員に公開） ───
function renderBorrowStatus() {
    const c = document.getElementById('borrow-status-list'); if (!c) return;
    const rented = books.filter(b => b.status === 'rented' && b.borrower_id);
    if (!rented.length) {
        c.innerHTML = '<p style="text-align:center;color:var(--muted);padding:16px;font-size:.85rem">現在貸出中の本はありません</p>';
        return;
    }

    // 利用者ごとにグループ化
    const userGroups = {};
    rented.forEach(b => {
        const uid = String(b.borrower_id);
        if (!userGroups[uid]) userGroups[uid] = [];
        userGroups[uid].push(b);
    });

    c.innerHTML = '';
    Object.keys(userGroups).forEach(uid => {
        const userName = usersMap[uid] || uid;
        const userBooks = userGroups[uid];
        const section = document.createElement('div');
        section.style.cssText = 'background:rgba(255,255,255,.03);border-radius:12px;padding:12px;margin-bottom:12px;border:1px solid var(--border)';

        // ヘッダー（利用者名）
        const head = document.createElement('div');
        head.style.cssText = 'font-size:.82rem;font-weight:700;color:var(--acc);margin-bottom:10px;display:flex;align-items:center;gap:6px';
        head.innerHTML = `<i class="fas fa-user-circle"></i> ${userName} さんの貸出中カード`;
        section.appendChild(head);

        // 本のリスト
        userBooks.forEach(b => {
            const item = document.createElement('div');
            item.style.cssText = 'display:flex;align-items:center;gap:10px;padding:6px 0;border-top:1px solid rgba(255,255,255,.05)';
            item.innerHTML =
                `<img src="${getImg(b)}" style="width:28px;height:40px;object-fit:cover;border-radius:3px;flex-shrink:0">` +
                `<div style="flex:1;min-width:0;font-size:.8rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${b.title}</div>`;
            section.appendChild(item);
        });
        c.appendChild(section);
    });
}


// ─── ① ユーザー管理 ───
async function fetchUsers() {
    const res = await callGAS("getUsers");
    if (res && res.success) renderUsers(res.users || []);
}

function renderUsers(users) {
    const tb = document.getElementById('user-table'); if (!tb) return;
    tb.innerHTML = '';
    users.forEach(u => {
        const isMe = me && String(u.id) === String(me.id);
        const tr = document.createElement('tr');
        tr.innerHTML =
            `<td>${u.id}</td>` +
            `<td><b>${u.name}</b></td>` +
            `<td>
                <select onchange="updateUserRole('${u.id}', this.value)" style="width:auto;padding:4px 8px;font-size:.82rem" ${isMe ? 'disabled' : ''}>
                    <option value="student" ${u.role !== 'admin' ? 'selected' : ''}>学生</option>
                    <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>管理者</option>
                </select>
            </td>` +
            `<td>${isMe ? '<span style="color:var(--muted);font-size:.78rem">自分</span>' :
                `<button class="btn btn-danger" style="padding:4px 10px;font-size:.78rem" onclick="deleteUser('${u.id}','${u.name}')">削除</button>`
            }</td>`;
        tb.appendChild(tr);
    });
}

async function updateUserRole(uid, role) {
    const res = await callGAS("updateUserRole", { id: uid, role });
    if (res && res.success) {
        toast(`権限を変更しました`);
        clearCache();
    }
    else alert((res && res.message) || "変更に失敗しました");
}

async function deleteUser(uid, name) {
    if (!confirm(`${name} さんを削除しますか？`)) return;
    const res = await callGAS("deleteUser", { id: uid });
    if (res && res.success) {
        toast(`削除しました`);
        clearCache();
        fetchUsers();
    }
    else alert((res && res.message) || "削除に失敗しました");
}

function switchAdminTab(tab) {
    console.log("[Admin] Switching to tab:", tab);
    const panels = {
        'books': document.getElementById('admin-panel-books'),
        'users': document.getElementById('admin-panel-users'),
        'maint': document.getElementById('admin-panel-maint')
    };
    const tabs = {
        'books': document.getElementById('admin-tab-books'),
        'users': document.getElementById('admin-tab-users'),
        'maint': document.getElementById('admin-tab-maint')
    };

    Object.keys(panels).forEach(k => { if (panels[k]) panels[k].style.display = k === tab ? 'block' : 'none'; });
    Object.keys(tabs).forEach(k => { if (tabs[k]) tabs[k].classList.toggle('active', k === tab); });

    if (tab === 'users') fetchUsers();
    else if (tab === 'books') renderAdmin();
}

/** メンテナンス: 貸出履歴の削除 */
async function adminClearLogs() {
    if (!confirm("⚠️ 本当にすべての貸出履歴（ログ）を削除しますか？\nこの操作は取り消せません。")) return;
    const res = await callGAS("clearLogs");
    if (res && res.success) {
        toast("履歴を削除しました");
        fetchHistory(); // マイページの履歴も更新
    } else {
        alert("削除に失敗しました: " + (res.message || ""));
    }
}

/** メンテナンス: 貸出状況の一括リセット */
async function adminResetLending() {
    if (!confirm("⚠️ すべての蔵書を「貸出可」にリセットしますか？\n現在誰かが借りている本もすべて返却済みの扱いになります。")) return;
    const res = await callGAS("resetLendingStatus");
    if (res && res.success) {
        toast("リセット完了");
        clearCache();
        await fetchData(true);
    } else {
        alert("リセットに失敗しました: " + (res.message || ""));
    }
}



/**
 * サムネイル画像が未登録の本を対象に OpenBD / Google Books から自動取得し、
 * スプレッドシートに書き戻す（バックグラウンド処理）。説明文のバックフィルも同時に実行。
 */
async function enrichData(list) {
    if (!list || list.length === 0) return;

    // API制限対策: セッション中で5分間のクールダウン
    const now = Date.now();
    const lastRun = sessionStorage.getItem('lib_enrich_last');
    if (lastRun && (now - lastRun < 5 * 60 * 1000)) return;
    sessionStorage.setItem('lib_enrich_last', now);

    // サムネイル or 説明文が欠けている本を抽出 (最大15件程度に制限)
    const targets = list.filter(b => (!b.thumbnail || !b.description) && b.isbn).slice(0, 15);
    if (targets.length === 0) return;

    console.log(`[enrichAPI] ${targets.length}冊の情報不足をサーバー経由で補完します...`);

    const isbns = targets.map(b => String(b.isbn).replace(/[' ]/g, ''));
    const res = await callGAS("bulkEnrichISBNs", { isbns });

    if (res && res.success && res.results) {
        let updated = false;
        const toSaveThumb = [];
        const toSaveDesc = [];

        targets.forEach(b => {
            const isbn = String(b.isbn).replace(/[' ]/g, '');
            const info = res.results[isbn];
            if (!info) return;

            if (info.thumbnail && !b.thumbnail) {
                b.thumbnail = info.thumbnail;
                toSaveThumb.push({ isbn, url: info.thumbnail });
                updated = true;
            }
            if (info.description && !b.description) {
                b.description = info.description;
                toSaveDesc.push({ isbn, description: info.description });
                updated = true;
            }
        });

        if (updated) {
            renderBooks();
            renderAdmin();
            renderBorrowStatus();

            // サーバー(シート)に書き戻し
            if (toSaveThumb.length) callGAS("saveThumbnailsBulk", toSaveThumb);
            if (toSaveDesc.length) callGAS("saveDescriptionsBulk", toSaveDesc);
        }
    }
}


async function fetchHistory() {
    if (!me) return;
    const res = await callGAS("getUserHistory", { uid: me.id });
    const tb = document.getElementById('hist-table');
    if (!tb) return;
    tb.innerHTML = '';
    if (!res || !res.success || !res.history || !res.history.length) {
        tb.innerHTML = '<tr><td colspan="3" style="text-align:center;color:var(--muted);padding:24px">履歴はありません</td></tr>';
        return;
    }
    res.history.forEach(function (l) {
        const d = new Date(l.timestamp);
        const ds = (d.getMonth() + 1) + '/' + d.getDate();
        const tr = document.createElement('tr');
        tr.innerHTML = '<td>' + ds + '</td><td>' + l.book_title + '</td><td>' + (l.action === 'borrow' ? '貸出' : '<span style="color:var(--muted)">返却</span>') + '</td>';
        tb.appendChild(tr);
    });
}

function getImg(b) {
    if (b.thumbnail) return b.thumbnail;
    const ini = b.title ? b.title.charAt(0) : '?';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="70" height="100"><rect width="70" height="100" fill="#1e293b" rx="6"/><text x="35" y="58" font-family="sans-serif" font-size="28" font-weight="bold" fill="#38bdf8" text-anchor="middle" dominant-baseline="middle">${ini}</text><text x="35" y="80" font-family="sans-serif" font-size="9" fill="#64748b" text-anchor="middle">No Cover</text></svg>`;
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

// ─── View ───
function gv(v) {
    if (curView === 'scanner' && scanning) stopScanner();
    curView = v;
    document.querySelectorAll('.view').forEach(function (e) { e.classList.remove('active'); });
    document.getElementById('view-' + v).classList.add('active');
    ['browse', 'scanner', 'mypage', 'admin'].forEach(function (n) {
        const da = document.getElementById('nav-' + n);
        const ma = document.getElementById('mn-' + n);
        if (da) da.classList.toggle('active', n === v);
        if (ma) ma.classList.toggle('active', n === v);
    });
    if (v === 'browse') window.scrollTo(0, 0);
    if (v === 'scanner') setTimeout(function () { startScanner(false); }, 300);
    if (v === 'mypage') { updateProfile(); renderMyBooks(); fetchHistory(); }
    if (v === 'admin') renderAdmin();
}

// ─── Render ───

/**
 * ISBNが同じ本を1グループにまとめる
 */
function groupBooks(list) {
    const map = new Map();
    list.forEach(b => {
        const key = String(b.isbn || '').replace(/[' ]/g, '') || ('title::' + b.title);
        if (!map.has(key)) {
            map.set(key, { key, rep: b, copies: [] });
        }
        map.get(key).copies.push(b);
    });
    return Array.from(map.values());
}

function renderBooks(f) {
    f = f || '';
    const c = document.getElementById('book-list'); if (!c) return;
    c.innerHTML = '';
    const fl = books.filter(function (b) {
        const haystack = (b.title + (b.author || '') + (b.isbn || '') + (b.publisher || '') + (b.description || '')).toLowerCase();
        return haystack.includes(f.toLowerCase());
    });
    if (!fl.length) {
        c.innerHTML = '<p style="text-align:center;color:var(--muted);padding:32px">該当する書籍はありません</p>';
        return;
    }


    const groups = groupBooks(fl);
    // 最新登録順（グループ内最大IDを代表に）
    groups.sort((a, b) => Math.max(...b.copies.map(x => parseInt(x.id) || 0)) - Math.max(...a.copies.map(x => parseInt(x.id) || 0)));

    groups.forEach(function (g) {
        const rep = g.rep;
        const copies = g.copies;
        const total = copies.length;
        const avail = copies.filter(x => x.status === 'available').length;
        const firstAvail = copies.find(x => x.status === 'available');
        const isMine = copies.some(x => String(x.borrower_id) === String(me && me.id) && x.status === 'rented');
        const myBook = copies.find(x => String(x.borrower_id) === String(me && me.id) && x.status === 'rented');

        const d = document.createElement('div');
        d.className = 'card book-card'; d.style.cursor = 'pointer';
        d.style.display = 'flex'; d.style.flexDirection = 'row';
        d.onclick = function (e) {
            if (e.target.tagName !== 'BUTTON' && !e.target.closest('button')) {
                openDetail(g.key);
            }
        };

        // バッジ表示
        let badgeHtml, btnHtml;
        if (avail > 0) {
            badgeHtml = `<span class="badge badge-ok">貸出可 ${avail}/${total}冊</span>`;
            btnHtml = `<button class="btn btn-primary" style="min-width:80px" onclick="event.stopPropagation();borrowBook('${firstAvail.id}')">借りる</button>`;
        } else if (isMine) {
            badgeHtml = `<span class="badge badge-ng">貸出中 ${total}/${total}冊</span>`;
            btnHtml = `<button class="btn btn-warn" style="min-width:80px" onclick="event.stopPropagation();doReturn('${myBook.id}')">返却</button>`;
        } else {
            badgeHtml = `<span class="badge badge-ng">貸出中 ${total}/${total}冊</span>`;
            btnHtml = `<button class="btn btn-outline" style="min-width:80px" onclick="event.stopPropagation();reserveBook('${rep.id}')">予約</button>`;
        }

        // 蔵書数バッジ（2冊以上のとき表示）
        const countBadge = total >= 2
            ? `<span style="font-size:.75rem;color:var(--muted);margin-left:6px">計${total}冊</span>`
            : '';

        d.innerHTML =
            `<img src="${getImg(rep)}" class="book-cover" onerror="this.src='https://via.placeholder.com/68x100'">` +
            `<div class="book-details" style="display:flex; flex-direction:column; justify-content:space-between">` +
            `<div><div class="book-title" style="margin-bottom:4px">${rep.title}${countBadge}</div>` +
            `<div class="book-author">${rep.author || ''} (${rep.publisheddate || rep.publishedDate || '-'})</div></div>` +
            `<div style="display:flex;justify-content:space-between;align-items:center;margin-top:auto;padding-top:12px">` +
            badgeHtml + btnHtml +
            '</div></div>';
        c.appendChild(d);
    });
}

function renderAdmin() {
    const tb = document.getElementById('admin-table'); if (!tb) return;
    tb.innerHTML = '';
    const q = (document.getElementById('admin-search') || { value: '' }).value.toLowerCase();
    const sort = (document.getElementById('admin-sort') || { value: 'id-desc' }).value;
    let list = books.filter(function (b) {
        return !q || (b.title + (b.author || '') + (b.isbn || '')).toLowerCase().includes(q);
    });
    // Sort
    list = list.slice().sort(function (a, b) {
        if (sort === 'id-asc') return (parseInt(a.id) || 0) - (parseInt(b.id) || 0);
        if (sort === 'title-asc') return (a.title || '').localeCompare(b.title || '', 'ja');
        if (sort === 'status') return (a.status === 'rented' ? 0 : 1) - (b.status === 'rented' ? 0 : 1);
        if (sort === 'no-thumb') return (!a.thumbnail ? 0 : 1) - (!b.thumbnail ? 0 : 1);
        return (parseInt(b.id) || 0) - (parseInt(a.id) || 0);
    });
    list.forEach(function (b) {
        const tr = document.createElement('tr');
        const ok = b.status === 'available';
        const hasImg = (b.thumbnail || b.image_api);
        const imgIndicator = hasImg
            ? `<div class="indicator-badge yes"><i class="fas fa-image"></i></div>`
            : `<div class="indicator-badge no"><i class="fas fa-minus"></i></div>`;

        tr.innerHTML = `<td>${b.id}</td><td><b>${b.title}</b></td><td>${b.author || ''}</td>` +
            `<td style="text-align:center">${imgIndicator}</td>` +
            `<td><span class="badge ${ok ? 'badge-ok' : 'badge-ng'}">${ok ? '可' : '中'}</span></td>` +
            `<td><button class="btn btn-outline" style="padding:6px;min-width:38px" onclick="openEditModal('${b.id}')">` +
            '<i class="fas fa-edit"></i></button></td>';
        tb.appendChild(tr);
    });
}

function renderMyBooks() {
    const c = document.getElementById('my-books'); if (!c) return;
    c.innerHTML = '';
    if (!me) return;
    const my = books.filter(function (b) { return String(b.borrower_id) === String(me.id) && b.status === 'rented'; });
    const cnt = document.getElementById('p-count'); if (cnt) cnt.textContent = my.length;
    if (!my.length) {
        c.innerHTML = '<div class="card" style="text-align:center;padding:24px"><p style="color:var(--muted)">現在借りている本はありません</p></div>';
        return;
    }
    my.forEach(function (b) {
        const d = document.createElement('div'); d.className = 'card book-card';
        d.innerHTML = `<img src="${getImg(b)}" class="book-cover" onerror="this.src='https://via.placeholder.com/68x100'">` +
            `<div class="book-details"><div class="book-title">${b.title}</div>` +
            `<div class="book-author" style="margin-bottom:8px">${b.author || ''}</div>` +
            `<button class="btn btn-warn" style="width:100%" onclick="doReturn('${b.id}')"><i class="fas fa-undo"></i> 返却する</button></div>`;
        c.appendChild(d);
    });
}

// ─── Detail Modal（グループ対応版） ───
function openDetail(groupKey) {
    // groupKeyはISBNまたは「title::タイトル」形式
    const copies = books.filter(b => {
        const key = String(b.isbn || '').replace(/[' ]/g, '') || ('title::' + b.title);
        return key === groupKey;
    });
    if (!copies.length) return;
    const rep = copies[0];
    const total = copies.length;
    const avail = copies.filter(x => x.status === 'available').length;

    // 基本情報をセット
    const cover = document.getElementById('d-cover'); if (cover) cover.src = getImg(rep);
    const title = document.getElementById('d-title'); if (title) title.textContent = rep.title;
    const author = document.getElementById('d-author'); if (author) author.textContent = rep.author || '';
    const pub = document.getElementById('d-pub'); if (pub) pub.textContent = rep.publisher || '-';
    const date = document.getElementById('d-date'); if (date) date.textContent = rep.publisheddate || rep.publishedDate || '-';
    const isbnEl = document.getElementById('d-isbn'); if (isbnEl) isbnEl.textContent = rep.isbn || '-';

    // ステータス（蔵書数表示）
    const st = document.getElementById('d-status');
    if (st) {
        const hasFree = avail > 0;
        st.className = 'badge ' + (hasFree ? 'badge-ok' : 'badge-ng');
        st.textContent = total >= 2 ? `貸出可 ${avail}/${total}冊` : (hasFree ? '貸出可' : '貸出中');
    }

    // アクション（蔵書が複数の場合は各冊個別に表示）
    const acts = document.getElementById('d-actions');
    if (acts) {
        acts.innerHTML = '';
        if (total === 1) {
            // 1冊だけの場合：従来通り
            const b = copies[0];
            const ok = b.status === 'available';
            if (ok) {
                acts.innerHTML = `<button class="btn btn-primary" style="width:100%" onclick="borrowBook('${b.id}');closeBookDetail()">この本を借りる</button>`;
            } else if (me && String(b.borrower_id) === String(me.id)) {
                acts.innerHTML = `<button class="btn btn-warn" style="width:100%" onclick="doReturn('${b.id}');closeBookDetail()">返却する</button>`;
            } else {
                acts.innerHTML = `<button class="btn btn-outline" style="width:100%" onclick="reserveBook('${b.id}');closeBookDetail()">予約する</button>`;
            }
        } else {
            // 複数冊の場合：個別リスト表示
            acts.innerHTML = `<p style="font-size:.82rem;color:var(--muted);margin-bottom:8px">蔵書一覧（${total}冊）</p>`;
            copies.forEach((b, idx) => {
                const ok = b.status === 'available';
                const isMyBook = me && String(b.borrower_id) === String(me.id) && b.status === 'rented';
                const row = document.createElement('div');
                row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-top:1px solid var(--border)';
                let btn;
                if (ok) {
                    btn = `<button class="btn btn-primary" style="padding:4px 12px;font-size:.8rem" onclick="borrowBook('${b.id}');closeBookDetail()">借りる</button>`;
                } else if (isMyBook) {
                    btn = `<button class="btn btn-warn" style="padding:4px 12px;font-size:.8rem" onclick="doReturn('${b.id}');closeBookDetail()">返却</button>`;
                } else {
                    btn = `<span class="badge badge-ng" style="font-size:.75rem">貸出中</span>`;
                }
                row.innerHTML = `<span style="font-size:.85rem">冊子 ${idx + 1}&nbsp;&nbsp;<span class="badge ${ok ? 'badge-ok' : 'badge-ng'}" style="font-size:.72rem">${ok ? '貸出可' : '貸出中'}</span></span>` + btn;
                acts.appendChild(row);
            });
        }
    }

    const modal = document.getElementById('detail-modal');
    if (modal) modal.classList.add('active');
}
function closeBookDetail() {
    const modal = document.getElementById('detail-modal');
    if (modal) modal.classList.remove('active');
}

// ─── Scanner ───
async function startScanner(force) {
    if (scanning && !force) return;
    const errEl = document.getElementById('cam-err');
    const startEl = document.getElementById('cam-start');
    if (startEl) startEl.style.display = 'none';
    if (errEl) errEl.textContent = 'カメラを起動中...';

    if (qr) { try { await qr.clear(); } catch (e) { } }
    qr = new Html5Qrcode("reader");

    const config = { fps: 15, qrbox: 250 };
    qr.start({ facingMode: "environment" }, config, onScan)
        .then(function () {
            scanning = true;
            const ov = document.getElementById('scan-overlay');
            if (ov) {
                ov.classList.add('active');
            }
            if (errEl) errEl.textContent = '';
        }).catch(err => {
            if (errEl) errEl.textContent = "カメラが見つからないか、許可されていません";
            if (startEl) startEl.style.display = 'flex';
        });
}
function onScan(code) { handleCode(code); }
function stopScanner() {
    const ov = document.getElementById('scan-overlay');
    if (ov) ov.classList.remove('active');
    if (!qr || !scanning) return;
    qr.stop().then(function () { qr.clear(); scanning = false; }).catch(function () { scanning = false; });
}
function handleCode(code) {
    if (!scanning) return;
    const b = books.find(function (x) { return String(x.isbn) === String(code) || String(x.id) === String(code); });
    stopScanner();
    const r = document.getElementById('scan-result'); if (!r) return;
    r.innerHTML = '';
    if (b) {
        const ok = b.status === 'available';
        r.innerHTML = `<div class="card book-card" style="margin-top:14px">` +
            `<img src="${getImg(b)}" class="book-cover">` +
            `<div class="book-details"><div class="book-title">${b.title}</div>` +
            `<p style="margin:10px 0;color:var(--acc);font-weight:600">${ok ? 'この本を借りますか？' : 'この本を返却しますか？'}</p>` +
            `<div style="display:flex;gap:8px">` +
            `<button class="btn btn-primary" style="flex:1" onclick="${ok ? 'borrowBook' : 'doReturn'}('${b.id}')">確定</button>` +
            `<button class="btn btn-outline" style="flex:1" onclick="resetScan()">キャンセル</button></div></div></div>`;
    } else {
        r.innerHTML = `<div style="text-align:center;margin-top:18px">` +
            `<p style="margin-bottom:10px">未登録: <b>${code}</b></p>` +
            `<button class="btn btn-outline" onclick="resetScan()">再スキャン</button></div>`;
    }
}
function resetScan() { document.getElementById('scan-result').innerHTML = ''; startScanner(true); }

// ─── Modal Scanner ───
function startModalScan() {
    const area = document.getElementById('modal-scan-area'); if (area) area.style.display = 'block';
    if (mqr) { try { mqr.clear(); } catch (e) { } }
    mqr = new Html5Qrcode('modal-reader');
    mqr.start({ facingMode: 'environment' }, { fps: 15, qrbox: 250 }, (c) => {
        stopModalScan();
        const isbnInp = document.getElementById('f-isbn'); if (isbnInp) isbnInp.value = c;
        lookupISBN();
    }).catch(err => console.error("Modal Scanner failed", err));
}
function stopModalScan() {
    const area = document.getElementById('modal-scan-area'); if (area) area.style.display = 'none';
    if (mqr) { mqr.stop().then(() => mqr.clear()); mqr = null; }
}

// ─── Book Registration ───

/** 蔵書数 UI 操作 */
function changeCopies(delta) {
    copiesToAdd = Math.max(1, Math.min(20, copiesToAdd + delta));
    updateCopiesUI();
}
function updateCopiesUI() {
    const d = document.getElementById('copies-display');
    if (d) d.textContent = copiesToAdd;
}

function openAddModal() {
    copiesToAdd = 1;
    updateCopiesUI();
    const modal = document.getElementById('book-modal');
    if (modal) modal.classList.add('active');
    const ttl = document.getElementById('modal-ttl'); if (ttl) ttl.textContent = '蔵書登録';
    const fid = document.getElementById('f-id'); if (fid) fid.value = '';
    const form = document.getElementById('book-form'); if (form) form.reset();

    // 説明文リセット
    const desc = document.getElementById('f-desc'); if (desc) desc.value = '';

    // 蔵書数UIと重複バナーをリセット
    const copiesRow = document.getElementById('copies-row'); if (copiesRow) copiesRow.style.display = 'flex';
    const dupBanner = document.getElementById('dup-banner'); if (dupBanner) dupBanner.style.display = 'none';
    clearPhoto();
}
function openEditModal(id) {
    const b = books.find(function (x) { return String(x.id) === String(id); }); if (!b) return;
    const modal = document.getElementById('book-modal');
    if (modal) modal.classList.add('active');
    const ttl = document.getElementById('modal-ttl'); if (ttl) ttl.textContent = '書誌情報の修正';
    // 編集時は蔵書数UIと重複バナーを非表示
    const copiesRow = document.getElementById('copies-row'); if (copiesRow) copiesRow.style.display = 'none';
    const dupBanner = document.getElementById('dup-banner'); if (dupBanner) dupBanner.style.display = 'none';

    document.getElementById('f-id').value = b.id;
    document.getElementById('f-isbn').value = b.isbn || '';
    document.getElementById('f-title').value = b.title;
    document.getElementById('f-author').value = b.author || '';
    document.getElementById('f-pub').value = b.publisher || '';
    document.getElementById('f-year').value = b.publisheddate || b.publishedDate || '';
    document.getElementById('f-desc').value = b.description || '';
    document.getElementById('f-img').value = b.thumbnail || '';

    if (b.thumbnail) {
        document.getElementById('photo-prev').src = b.thumbnail;
        document.getElementById('photo-area').classList.add('has-photo');
    } else {
        clearPhoto();
    }
}
function closeBookModal() {
    const modal = document.getElementById('book-modal');
    if (modal) modal.classList.remove('active');
    stopModalScan();
}


async function onFormSubmit(e) {
    e.preventDefault();
    const btn = document.getElementById('save-btn');
    if (btn) { btn.disabled = true; btn.textContent = '保存中...'; }

    const id = document.getElementById('f-id').value;
    const data = {
        id: id,
        isbn: document.getElementById('f-isbn').value || '',
        title: document.getElementById('f-title').value || '',
        author: document.getElementById('f-author').value || '',
        publisher: document.getElementById('f-pub').value || '',
        publishedDate: document.getElementById('f-year').value || '',
        description: document.getElementById('f-desc').value || '',
        thumbnail: photoB64 || document.getElementById('f-img').value || ''
    };

    // Drive保存（Base64の場合）
    if (photoB64 && photoB64.startsWith('data:image')) {
        const imgRes = await callGAS("saveImageToDrive", { base64: photoB64, title: data.title });
        if (imgRes && imgRes.success) data.thumbnail = imgRes.url;
    }

    let res;
    if (id) {
        // 編集時: 1冊更新
        res = await callGAS("updateBook", data);
    } else {
        // 新規登録: 蔵書数分一括登録
        const copies = copiesToAdd || 1;
        if (btn) btn.textContent = `登録中 (${copies}冊)...`;
        const booksArray = Array.from({ length: copies }, () => ({ ...data }));
        res = await callGAS("addBooksBulk", booksArray);
    }

    if (btn) { btn.disabled = false; btn.textContent = '保存'; }

    if (res && res.success) {
        const copies = copiesToAdd || 1;
        toast(id ? '更新完了' : `${copies}冊登録完了！`);
        clearCache();
        closeBookModal();
        await fetchData(true);
    } else {
        alert((res && res.message) || "保存に失敗しました");
    }
}


function onPhotoSelect(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function (e) {
        photoB64 = e.target.result;
        document.getElementById('photo-prev').src = photoB64;
        document.getElementById('photo-area').classList.add('has-photo');
    };
    reader.readAsDataURL(file);
}
function clearPhoto() {
    photoB64 = null;
    const area = document.getElementById('photo-area'); if (area) area.classList.remove('has-photo');
    const prev = document.getElementById('photo-prev'); if (prev) prev.src = '';
}

/**
 * 著者名の余分な情報（カンマ区切り・生涯年）をクリーニング
 */
function cleanAuthorName(authors) {
    if (!authors || !authors.length) return '';
    let raw = Array.isArray(authors) ? authors.join(', ') : String(authors);

    // 1. 生没年パターンをより広範囲に除去 (かっこ内、または剥き出しの 19xx-)
    // カンマ区切りの生年も含む (e.g. "村上, 春樹, 1949-")
    raw = raw.replace(/[（\(\[\［]\s*\d{4}[-–－—~～〜,]\s*\d*?\s*[）\)\]］]/g, ' ');
    raw = raw.replace(/[,，]?\s*\d{4}[-–－—~～〜]\d*/g, ' ');

    // 年号単体（1984 など）が著者名として残るのを防ぐ
    raw = raw.replace(/\b\d{4}\b/g, ' ');

    // 2. カンマ、セミコロン、中黒、全角コンマなどをすべて半角スペースに
    raw = raw.replace(/[，,;；、。・]/g, ' ');

    // 3. [著][編] などの役割表記を消す
    raw = raw.replace(/[\[\(]?[著編訳監抄修解校]者?[\]\)]?/g, ' ');

    // 4. 単語ごとに分割してクリーンアップし、再結合
    return raw.split(/\s+/).map(a => a.trim())
        .filter(a => a && !/^\d+$/.test(a)) // 数字だけの要素（西暦の残りなど）を除外
        .join(' ')
        .replace(/\s+/g, ' ') // 連続スペースを1つに
        .trim();
}

async function lookupISBN() {
    const isbnVal = document.getElementById('f-isbn').value.trim();
    if (!isbnVal) return;

    const btn = document.getElementById('isbn-btn');
    const st = document.getElementById('isbn-status');
    if (btn) { btn.disabled = true; btn.textContent = '検索中...'; }
    if (st) st.textContent = '書籍情報を取得中...';

    // ── 重複ISBNチェック ──
    const cleanIsbn = isbnVal.replace(/[' ]/g, '');
    const existing = books.filter(b => String(b.isbn || '').replace(/[' ]/g, '') === cleanIsbn);
    const dupBanner = document.getElementById('dup-banner');
    const dupMsg = document.getElementById('dup-msg');
    if (existing.length > 0 && dupBanner && dupMsg) {
        const avail = existing.filter(b => b.status === 'available').length;
        dupMsg.textContent = `現在 ${existing.length}冊（貸出可 ${avail}冊）`;
        dupBanner.style.display = 'block';
    } else if (dupBanner) {
        dupBanner.style.display = 'none';
    }



    const res = await callGAS("lookupISBN", { isbn: isbnVal });
    if (res && res.items && res.items.length > 0) {
        const v = res.items[0].volumeInfo;
        document.getElementById('f-title').value = v.title || '';
        document.getElementById('f-author').value = cleanAuthorName(v.authors);
        document.getElementById('f-pub').value = v.publisher || '';
        document.getElementById('f-year').value = (v.publishedDate || '').substring(0, 4);
        document.getElementById('f-desc').value = v.description || '';

        const cover = v.imageLinks
            ? (v.imageLinks.thumbnail || v.imageLinks.smallThumbnail || '').replace(/^http:/, 'https:')
            : '';

        if (cover) {
            // ② まず即座にプレビュー表示
            document.getElementById('f-img').value = cover;
            document.getElementById('photo-prev').src = cover;
            document.getElementById('photo-area').classList.add('has-photo');
            if (st) st.textContent = '✅ ' + (v.title || '');

            // ③ バックグラウンドでDriveに即保存（登録フォーム送信時に確実なURLを使うため）
            if (st) st.textContent = '📤 表紙をDriveに保存中...';
            try {
                const imgRes = await callGAS("saveImageToDrive", {
                    base64: cover,   // GAS側でUrlFetchAppにより画像を取得・保存
                    title: v.title || 'book'
                });
                if (imgRes && imgRes.success) {
                    document.getElementById('f-img').value = imgRes.url;
                    if (st) st.textContent = '✅ ' + (v.title || '') + '（画像Driveに保存済）';
                } else {
                    // Drive保存失敗時はURLのまま継続（エラーにはしない）
                    if (st) st.textContent = '✅ ' + (v.title || '');
                }
            } catch (e) {
                if (st) st.textContent = '✅ ' + (v.title || '');
            }
        } else {
            if (st) st.textContent = '✅ ' + (v.title || '') + '（表紙画像なし）';
        }
    } else {
        if (st) st.textContent = '⚠️ 見つかりませんでした。手動で入力してください';
    }
    if (btn) { btn.disabled = false; btn.textContent = '手動で書籍情報を取得'; }
}

// ─── Borrow / Return Actions (Optimistic UI 改善版) ───
async function borrowBook(id) {
    if (!me) return;
    const b = books.find(x => String(x.id) === String(id));
    if (!b || b.status !== 'available') return;

    // --- Optimistic Update ---
    const oldStatus = b.status;
    const oldBorrower = b.borrower_id;

    b.status = 'rented';
    b.borrower_id = me.id;

    // 即座にUI反映
    renderBooks();
    renderMyBooks();
    renderBorrowStatus();
    toast('貸出処理を開始しました...');

    // API呼び出し (裏で実行)
    const res = await callGAS("borrowBook", { id, uid: me.id });
    if (res && res.success) {
        toast('貸出を完了しました');
        clearCache();
        fetchData(true); // バックグラウンドで最終同期
    } else {
        // 失敗時はロールバック
        b.status = oldStatus;
        b.borrower_id = oldBorrower;
        renderBooks();
        renderMyBooks();
        renderBorrowStatus();
        alert((res && res.message) || "エラーが発生しました。元の状態に戻します。");
    }
}

async function doReturn(id) {
    if (!me || !confirm('返却しますか？')) return;
    const b = books.find(x => String(x.id) === String(id));
    if (!b) return;

    // --- Optimistic Update ---
    const oldStatus = b.status;
    const oldBorrower = b.borrower_id;

    b.status = 'available';
    b.borrower_id = null;

    renderBooks();
    renderMyBooks();
    renderBorrowStatus();
    toast('返却処理を開始しました...');

    const res = await callGAS("returnBook", { id, uid: me.id });
    if (res && res.success) {
        toast('返却を完了しました');
        clearCache();
        fetchData(true);
    } else {
        // 失敗時はロールバック
        b.status = oldStatus;
        b.borrower_id = oldBorrower;
        renderBooks();
        renderMyBooks();
        renderBorrowStatus();
        alert((res && res.message) || "エラーが発生しました。元の状態に戻します。");
    }
}

async function reserveBook(id) {
    toast('予約リクエストを送信中...');
    const res = await callGAS("reserveBook", { id, uid: me.id });
    if (res && res.success) {
        toast('予約しました');
        clearCache();
        fetchData(true);
    }
    else alert((res && res.message) || "予約に失敗しました");
}

function setLoading(s) {
    const lo = document.getElementById('loading-overlay');
    if (lo) lo.style.display = s ? 'flex' : 'none';
}

// ─── Bulk ───
function openBulkModal() {
    bulkQueue = [];
    document.getElementById('bulk-list').innerHTML = '';
    document.getElementById('bulk-isbn-input').value = '';
    document.getElementById('bulk-count').textContent = '0';
    const modal = document.getElementById('bulk-modal');
    if (modal) modal.classList.add('active');
    setTimeout(() => {
        const input = document.getElementById('bulk-isbn-input');
        if (input) input.focus();
    }, 400);
}
function closeBulkModal() {
    const modal = document.getElementById('bulk-modal');
    if (modal) modal.classList.remove('active');
}
function onBulkKey(e) {
    if (e.key === 'Enter') {
        const isbn = e.target.value.trim();
        if (isbn.length >= 10) addBulkISBN(isbn);
        e.target.value = '';
    }
}
async function addBulkISBN(isbn) {
    toast("スキャン: " + isbn);
    const res = await callGAS("lookupISBNForBulk", { isbn });
    if (res && !res.error) {
        // 既存ISBNチェック（スプレッドシートの蔵書 + 今回のキュー内）
        const cleanIsbn = String(isbn).replace(/[' ]/g, '');
        const existInDB = books.filter(b => String(b.isbn || '').replace(/[' ]/g, '') === cleanIsbn);
        const existInQueue = bulkQueue.filter(b => String(b.isbn || '').replace(/[' ]/g, '') === cleanIsbn);
        res.dupCount = existInDB.length;       // DB内の既存数
        res.queueDup = existInQueue.length;    // 今回のキュー内での重複数
        res.author = cleanAuthorName(res.author); // 著者名をクリーンアップ
        bulkQueue.push(res);
        renderBulkList();
    } else {
        toast("⚠️ 取得失敗: " + isbn);
    }
}
function renderBulkList() {
    const list = document.getElementById('bulk-list');
    list.innerHTML = '';
    bulkQueue.forEach((item, idx) => {
        const isDup = item.dupCount > 0;
        const isQueueDup = item.queueDup > 0;
        const d = document.createElement('div');
        d.className = 'card';
        d.style.cssText = `margin-bottom:6px;border:1px solid ${isDup ? 'rgba(245,158,11,.5)' : 'var(--border)'};padding:10px 12px;display:flex;justify-content:space-between;align-items:center;gap:8px`;

        let badges = '';
        if (isDup) {
            badges += `<span style="font-size:.72rem;background:rgba(245,158,11,.18);color:var(--warn);border:1px solid rgba(245,158,11,.4);border-radius:6px;padding:2px 7px;white-space:nowrap">⚠️ 既に${item.dupCount}冊</span> `;
        }
        if (isQueueDup) {
            badges += `<span style="font-size:.72rem;background:rgba(148,163,184,.15);color:var(--muted);border:1px solid var(--border);border-radius:6px;padding:2px 7px;white-space:nowrap">🔁 重複</span>`;
        }

        d.innerHTML =
            `<div style="flex:1;min-width:0">` +
            `<div style="font-weight:600;font-size:.9rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${item.title || '（タイトル不明）'}</div>` +
            `<div style="font-size:.75rem;color:var(--muted);margin-top:2px">${item.isbn}</div>` +
            `</div>` +
            `<div style="display:flex;gap:4px;align-items:center;flex-shrink:0">${badges}` +
            `<button onclick="bulkQueue.splice(${idx},1);renderBulkList()" style="background:none;border:none;color:var(--muted);cursor:pointer;font-size:1.1rem;padding:2px 4px">✕</button>` +
            `</div>`;
        list.appendChild(d);
    });
    document.getElementById('bulk-count').textContent = bulkQueue.length;

    // 重複サマリーを表示
    const dupTotal = bulkQueue.filter(b => b.dupCount > 0).length;
    const summary = document.getElementById('bulk-dup-summary');
    if (summary) {
        summary.textContent = dupTotal > 0 ? `⚠️ ${dupTotal}冊が既に登録済みです（追加登録されます）` : '';
        summary.style.display = dupTotal > 0 ? 'block' : 'none';
    }
}

async function saveBulk() {
    if (!bulkQueue.length) return;
    const btn = document.getElementById('bulk-save-btn');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 保存中...';
    }

    const res = await callGAS("addBooksBulk", bulkQueue);
    if (res && res.success) {
        toast("すべて登録しました");
        clearCache();
        closeBulkModal();
        await fetchData(true);
    }
    else {
        alert("保存に失敗しました: " + (res.message || ""));
        if (btn) {
            btn.disabled = false;
            btn.textContent = '一括保存する';
        }
    }
}

// ─── NDL (国立国会図書館) 検索 ───────────────────────────────────
function openNDLModal() {
    console.log("[AcademicSearch] Opening modal...");
    let m = document.getElementById('ndl-modal');
    if (!m) {
        m = document.createElement('div');
        m.id = 'ndl-modal';
        m.classList.add('modal-overlay');
        m.innerHTML = `
        <div class="modal" style="max-width:640px">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px">
                <h3>学術資料 検索 (NDL & CiNii Research)</h3>
                <button onclick="closeNDLModal()" style="background:none;border:none;color:var(--muted);font-size:1.5rem;cursor:pointer">&times;</button>
            </div>
            <p style="font-size:.78rem;color:var(--muted);margin-bottom:12px;background:rgba(255,255,255,.03);padding:8px;border-radius:6px">
                <i class="fas fa-info-circle"></i> 国立国会図書館(NDL)の蔵書や、CiNii Researchの学術論文・データベースから情報を検索できます。
            </p>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
                <select id="search-source" style="padding:10px;font-size:.85rem;background:#f8fafc;color:var(--txt);border-radius:12px;font-weight:700;border:1px solid var(--border)">
                    <option value="both">両方から検索</option>
                    <option value="ndl">国会図書館(NDL)</option>
                    <option value="cinii">CiNii Research</option>
                </select>
                <select id="ndl-type" style="padding:10px;font-size:.85rem;border-radius:12px;background:#f8fafc;border:1px solid var(--border)">
                    <option value="">すべての資料</option>
                    <option value="1">一般図書</option>
                    <option value="4">論文・記事</option>
                    <option value="5">博士論文</option>
                </select>
                <input type="text" id="ndl-query" placeholder="キーワード・タイトル・著者名を入力" style="grid-column:span 2;width:100%;padding:14px;border:1px solid var(--border);border-radius:12px;font-size:1rem">
            </div>
            <button class="btn btn-primary" style="width:100%;margin-bottom:14px" onclick="doNDLSearch()">検索開始</button>
            <div id="ndl-results" style="max-height:380px;overflow-y:auto"></div>
        </div>`;
        document.body.appendChild(m);
    }
    m.classList.add('active');
    setTimeout(() => { const q = document.getElementById('ndl-query'); if (q) q.focus(); }, 100);
}
function closeNDLModal() {
    const m = document.getElementById('ndl-modal');
    if (m) m.classList.remove('active');
}
async function doNDLSearch() {
    const query = (document.getElementById('ndl-query').value || '').trim();
    const source = document.getElementById('search-source').value;
    const mediatype = document.getElementById('ndl-type').value;
    if (!query) return;
    const resultsEl = document.getElementById('ndl-results');
    resultsEl.innerHTML = '<p style="text-align:center;color:var(--muted);padding:24px">🔍 検索中...</p>';

    let results = [];
    let errors = [];

    const callNDL = async () => {
        const res = await callGAS('searchNDL', { query, mediatype });
        if (res && res.success) results = results.concat(res.results || []);
        else if (res) errors.push(`NDL: ${res.message}`);
    };

    const callCiNii = async () => {
        const res = await callGAS('searchCiNii', { query });
        if (res && res.success) results = results.concat(res.results || []);
        else if (res) errors.push(`CiNii: ${res.message}`);
    };

    if (source === 'both') {
        await Promise.all([callNDL(), callCiNii()]);
    } else if (source === 'cinii') {
        await callCiNii();
    } else {
        await callNDL();
    }

    if (results.length === 0 && errors.length > 0) {
        resultsEl.innerHTML = `<p style="text-align:center;color:var(--danger);padding:16px">取得に失敗しました:<br>${errors.join('<br>')}</p>`;
        return;
    }

    // 重複除去（タイトルと著者で簡易判定）
    const uniqueResults = [];
    const seen = new Set();
    results.forEach(r => {
        const key = (r.title + r.author).replace(/\s/g, '');
        if (!seen.has(key)) {
            seen.add(key);
            uniqueResults.push(r);
        }
    });

    renderNDLResults(uniqueResults);
}
function renderNDLResults(results) {
    const el = document.getElementById('ndl-results');
    if (!results.length) {
        el.innerHTML = '<p style="text-align:center;color:var(--muted);padding:24px">結果が見つかりませんでした</p>';
        return;
    }
    el.innerHTML = '';
    el._results = results;
    results.forEach((r, i) => {
        const sourceLabel = `<span style="font-size:.65rem;border:1px solid currentColor;border-radius:4px;padding:0 4px;margin-right:6px;opacity:.7">${r.source || 'NDL'}</span>`;
        const catLabel = r.category ? `<span style="font-size:.7rem;background:rgba(56,189,248,.15);color:var(--acc);border:1px solid rgba(56,189,248,.3);border-radius:5px;padding:1px 6px;margin-left:6px">${r.category}</span>` : '';
        const d = document.createElement('div');
        d.style.cssText = 'padding:12px;border-bottom:1px solid var(--border);transition:background .15s';
        d.onmouseover = () => d.style.background = 'rgba(56,189,248,.06)';
        d.onmouseout = () => d.style.background = '';
        d.innerHTML =
            `<div style="font-weight:600;font-size:.9rem;margin-bottom:3px">${sourceLabel}${r.title}${catLabel}</div>` +
            `<div style="font-size:.78rem;color:var(--muted)">${r.author || '著者不明'} ／ ${r.publisher || ''} ${r.publishedDate ? '(' + r.publishedDate + ')' : ''}</div>` +
            (r.description ? `<div style="font-size:.76rem;color:var(--muted);margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${r.description}</div>` : '') +
            `<div style="margin-top:8px;display:flex;gap:8px;align-items:center">` +
            `<button class="btn btn-outline" style="padding:4px 12px;font-size:.8rem" onclick="fillFromNDL(${i})">⬆️ フォームに入力</button>` +
            (r.link ? `<a href="${r.link}" target="_blank" style="font-size:.75rem;color:var(--acc);text-decoration:none">詳細を見る →</a>` : '') +
            `</div>`;
        el.appendChild(d);
    });
}
function fillFromNDL(idx) {
    const el = document.getElementById('ndl-results');
    const results = el && el._results;
    if (!results || !results[idx]) return;
    const r = results[idx];
    const set = (id, val) => { const e = document.getElementById(id); if (e) e.value = val || ''; };
    set('f-isbn', r.isbn || '');
    set('f-title', r.title);
    set('f-author', cleanAuthorName(r.author));
    set('f-pub', r.publisher);
    set('f-year', r.publishedDate);
    set('f-desc', r.description || ''); // NDLの説明文も取得
    closeNDLModal();
    toast('フォームに入力しました');
    if (r.isbn) {
        const fIsbn = document.getElementById('f-isbn');
        if (fIsbn) { fIsbn.value = r.isbn; lookupISBN(); }
    }
}

// 著者名の生年や不要な記号を除去
function cleanAuthorName(authors) {
    if (!authors || !authors.length) return '';
    let raw = Array.isArray(authors) ? authors.join(', ') : String(authors);

    // 生年・没年（ (1922-2003) や [1888- ] など）を削除
    raw = raw.replace(/[（\(\[\［]\s*\d{4}[-–－—~～〜,]\s*\d*?\s*[）\)\]］]/g, ' ');
    // カンマ+生年（ , 1922- ）を削除
    raw = raw.replace(/[,，]?\s*\d{4}[-–－—~～〜]\d*/g, ' ');
    // 単立の西暦
    raw = raw.replace(/\b\d{4}\b/g, ' ');
    // 不要な記号
    raw = raw.replace(/[，,;；、。・]/g, ' ');
    // 役割語
    raw = raw.replace(/[\[\(]?[著編訳監抄修解校]者?[\]\)]?/g, ' ');

    return raw.split(/\s+/)
        .map(a => a.trim())
        .filter(a => a && !/^\d+$/.test(a)) // 数字のみの要素を除去
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// グローバルに公開
window.openDetail = openDetail;

// ========================================
// 📷 本棚写真からAI蔵書登録 (Gemini Vision + 書誌照合)
// ========================================
const shelfState = {
    photoDataUrl: null,
    photoMimeType: 'image/jpeg',
    photoPreviewable: true,
    items: [],
    analyzing: false,
    abortController: null,
    elapsedTimer: null,
    modelUsed: '',
    uidSeq: 1
};

function escHtml(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeBookKey(str) {
    return String(str || '')
        .toLowerCase()
        .replace(/[！-～]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xFEE0))
        .replace(/[\s　・：:／/\-―－—「」『』()（）\[\]【】、。,.!！?？]/g, '');
}

function findExistingDuplicates(isbn, title) {
    const cleanIsbn = String(isbn || '').replace(/[^0-9Xx]/g, '');
    const normTitle = normalizeBookKey(title);
    if (!cleanIsbn && !normTitle) return [];
    return books.filter(b => {
        const bIsbn = String(b.isbn || '').replace(/[^0-9Xx]/g, '');
        if (cleanIsbn && bIsbn && bIsbn === cleanIsbn) return true;
        if (normTitle && normTitle.length >= 3) {
            const bTitle = normalizeBookKey(b.title);
            if (bTitle && bTitle === normTitle) return true;
        }
        return false;
    });
}

function setShelfStepIndicator(step) {
    for (let i = 1; i <= 3; i++) {
        const el = document.getElementById(`shelf-ind-${i}`);
        if (!el) continue;
        el.classList.remove('active', 'done');
        if (i < step) el.classList.add('done');
        else if (i === step) el.classList.add('active');
    }
}

function showShelfError(htmlMsg) {
    const box = document.getElementById('shelf-error-box');
    if (!box) return;
    if (!htmlMsg) {
        box.style.display = 'none';
        box.innerHTML = '';
        return;
    }
    box.innerHTML = htmlMsg;
    box.style.display = 'block';
}

function openShelfModal() {
    const modal = document.getElementById('shelf-modal');
    if (!modal) return;
    showShelfError('');
    if (shelfState.items.length > 0) {
        showShelfReviewStep();
    } else {
        showShelfUploadStep();
    }
    modal.classList.add('active');
}

function closeShelfModal() {
    if (shelfState.analyzing) {
        toast('AI解析中です。完了までもう少しお待ちください');
        return;
    }
    const modal = document.getElementById('shelf-modal');
    if (modal) modal.classList.remove('active');
}

function showShelfUploadStep() {
    document.getElementById('shelf-step-upload').style.display = 'block';
    document.getElementById('shelf-loading').style.display = 'none';
    document.getElementById('shelf-step-review').style.display = 'none';
    const backBtn = document.getElementById('shelf-back-to-review-btn');
    if (backBtn) backBtn.style.display = shelfState.items.length > 0 ? 'inline-flex' : 'none';
    setShelfStepIndicator(1);
}

function showShelfReviewStep() {
    document.getElementById('shelf-step-upload').style.display = 'none';
    document.getElementById('shelf-loading').style.display = 'none';
    document.getElementById('shelf-step-review').style.display = 'block';
    setShelfStepIndicator(2);
    renderShelfList();
}

function openShelfAddMorePhoto() {
    showShelfError('');
    resetShelfPhoto();
    showShelfUploadStep();
}

function resetShelfPhoto() {
    shelfState.photoDataUrl = null;
    shelfState.photoMimeType = 'image/jpeg';
    shelfState.photoPreviewable = true;
    const camIn = document.getElementById('shelf-cam-input');
    const fileIn = document.getElementById('shelf-file-input');
    if (camIn) camIn.value = '';
    if (fileIn) fileIn.value = '';
    document.getElementById('shelf-upload-placeholder').style.display = 'block';
    document.getElementById('shelf-preview-wrap').style.display = 'none';
    const conv = document.getElementById('shelf-converting-msg');
    if (conv) conv.style.display = 'none';
    const imgEl = document.getElementById('shelf-preview-img');
    if (imgEl) { imgEl.src = ''; imgEl.style.display = 'block'; }
    const heicFb = document.getElementById('shelf-heic-fallback');
    if (heicFb) heicFb.style.display = 'none';
    const rotBtn = document.getElementById('shelf-rotate-btn');
    if (rotBtn) rotBtn.style.display = 'inline-flex';
    const btn = document.getElementById('shelf-analyze-btn');
    if (btn) btn.disabled = true;
}

function confirmResetShelfAll() {
    if (shelfState.items.length > 0 && !confirm('読み取った候補リストをクリアして最初からやり直しますか？')) return;
    shelfState.items = [];
    shelfState.modelUsed = '';
    showShelfError('');
    resetShelfPhoto();
    showShelfUploadStep();
}

function onShelfPhotoSelect(input) {
    const file = input && input.files && input.files[0];
    if (!file) return;
    loadShelfPhotoFile(file);
}

function isHeicFile(file) {
    const name = String((file && file.name) || '').toLowerCase();
    const type = String((file && file.type) || '').toLowerCase();
    return /\.(heic|heif)$/i.test(name) || type.includes('heic') || type.includes('heif');
}

function ensureHeic2AnyLoaded() {
    if (typeof window.heic2any === 'function') return Promise.resolve(window.heic2any);
    if (window._heic2anyPromise) return window._heic2anyPromise;
    window._heic2anyPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js';
        s.async = true;
        s.onload = () => (typeof window.heic2any === 'function' ? resolve(window.heic2any) : reject(new Error('heic2any load failed')));
        s.onerror = () => reject(new Error('heic2any script load error'));
        document.head.appendChild(s);
    });
    return window._heic2anyPromise;
}

function setShelfConvertingUI(visible, text) {
    const conv = document.getElementById('shelf-converting-msg');
    const txt = document.getElementById('shelf-converting-text');
    const ph = document.getElementById('shelf-upload-placeholder');
    const wrap = document.getElementById('shelf-preview-wrap');
    if (txt && text) txt.textContent = text;
    if (conv) conv.style.display = visible ? 'block' : 'none';
    if (visible) {
        if (ph) ph.style.display = 'none';
        if (wrap) wrap.style.display = 'none';
    }
}

function applyShelfPreviewImage(dataUrl) {
    shelfState.photoDataUrl = dataUrl;
    shelfState.photoMimeType = 'image/jpeg';
    shelfState.photoPreviewable = true;
    setShelfConvertingUI(false);
    const imgEl = document.getElementById('shelf-preview-img');
    const heicFb = document.getElementById('shelf-heic-fallback');
    const rotBtn = document.getElementById('shelf-rotate-btn');
    if (imgEl) { imgEl.src = dataUrl; imgEl.style.display = 'block'; }
    if (heicFb) heicFb.style.display = 'none';
    if (rotBtn) rotBtn.style.display = 'inline-flex';
    document.getElementById('shelf-upload-placeholder').style.display = 'none';
    document.getElementById('shelf-preview-wrap').style.display = 'flex';
    const btn = document.getElementById('shelf-analyze-btn');
    if (btn) btn.disabled = false;
}

function applyShelfRawHeicFallback(file, dataUrl) {
    shelfState.photoDataUrl = dataUrl;
    shelfState.photoMimeType = 'image/heic';
    shelfState.photoPreviewable = false;
    setShelfConvertingUI(false);
    const imgEl = document.getElementById('shelf-preview-img');
    const heicFb = document.getElementById('shelf-heic-fallback');
    const heicName = document.getElementById('shelf-heic-name');
    const rotBtn = document.getElementById('shelf-rotate-btn');
    if (imgEl) { imgEl.src = ''; imgEl.style.display = 'none'; }
    if (heicName) heicName.textContent = file.name || 'HEIC画像';
    if (heicFb) heicFb.style.display = 'block';
    if (rotBtn) rotBtn.style.display = 'none';
    document.getElementById('shelf-upload-placeholder').style.display = 'none';
    document.getElementById('shelf-preview-wrap').style.display = 'flex';
    const btn = document.getElementById('shelf-analyze-btn');
    if (btn) btn.disabled = false;
}

function readBlobAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(e.target.result);
        reader.onerror = () => reject(new Error('FileReader error'));
        reader.readAsDataURL(blob);
    });
}

async function convertHeicAndLoad(file) {
    setShelfConvertingUI(true, 'iPhone写真 (HEIC) をJPEGに変換しています...');
    try {
        const heic2any = await ensureHeic2AnyLoaded();
        const converted = await heic2any({
            blob: file,
            toType: 'image/jpeg',
            quality: 0.85
        });
        const jpegBlob = Array.isArray(converted) ? converted[0] : converted;
        const dataUrl = await readBlobAsDataUrl(jpegBlob);
        compressShelfImage(dataUrl, 0, applyShelfPreviewImage, () => {
            setShelfConvertingUI(false);
            showShelfError('<b>画像の読み込みに失敗しました。</b>JPEG/PNG形式に変換してからお試しください。');
            resetShelfPhoto();
        });
    } catch (err) {
        console.warn('HEIC browser conversion failed, trying direct Gemini HEIC upload:', err);
        // 変換ライブラリが使えない場合でも 4.5MB 以下なら Gemini へ直接 HEIC 送信可能
        if (file.size && file.size <= 4.5 * 1024 * 1024) {
            try {
                const rawUrl = await readBlobAsDataUrl(file);
                applyShelfRawHeicFallback(file, rawUrl);
                return;
            } catch (e2) { }
        }
        setShelfConvertingUI(false);
        showShelfError('<b>HEIC画像の読み込みに失敗しました。</b><br>ファイルサイズが大きいか変換に対応していない形式です。iPhoneの「設定 → カメラ → フォーマット → 互換性優先」にするか、JPEG形式で保存してからお試しください。');
        resetShelfPhoto();
    }
}

async function loadShelfPhotoFile(file) {
    showShelfError('');
    if (isHeicFile(file)) {
        await convertHeicAndLoad(file);
        return;
    }

    setShelfConvertingUI(true, '画像を読み込んで最適化しています...');
    try {
        const dataUrl = await readBlobAsDataUrl(file);
        compressShelfImage(
            dataUrl,
            0,
            applyShelfPreviewImage,
            async () => {
                // 拡張子が .jpg 等でも中身が HEIC のケースがあるため自動フォールバック
                await convertHeicAndLoad(file);
            }
        );
    } catch (e) {
        setShelfConvertingUI(false);
        toast('画像の読み込みに失敗しました');
        resetShelfPhoto();
    }
}

/**
 * スマホの高解像度写真を背表紙が読める画質を保ちつつリサイズ＆圧縮（最大長辺1024px・高速送信）
 */
function compressShelfImage(dataUrl, rotateDeg, callback, onError) {
    const img = new Image();
    img.onload = function () {
        const MAX_DIM = 1024;
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        const scale = Math.min(1, MAX_DIM / Math.max(w, h));
        w = Math.round(w * scale);
        h = Math.round(h * scale);

        const canvas = document.createElement('canvas');
        const rad = (rotateDeg % 360) * Math.PI / 180;
        const swap = Math.abs(rotateDeg % 180) === 90;
        canvas.width = swap ? h : w;
        canvas.height = swap ? w : h;

        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(rad);
        ctx.drawImage(img, -w / 2, -h / 2, w, h);

        callback(canvas.toDataURL('image/jpeg', 0.78));
    };
    img.onerror = function () {
        if (typeof onError === 'function') onError();
        else toast('画像の読み込みに失敗しました');
    };
    img.src = dataUrl;
}

function rotateShelfPhoto() {
    if (!shelfState.photoDataUrl || !shelfState.photoPreviewable) return;
    compressShelfImage(shelfState.photoDataUrl, 90, (rotatedUrl) => {
        shelfState.photoDataUrl = rotatedUrl;
        document.getElementById('shelf-preview-img').src = rotatedUrl;
    });
}

function openShelfLightbox() {
    if (!shelfState.photoDataUrl || !shelfState.photoPreviewable) return;
    const lb = document.getElementById('shelf-photo-lightbox');
    const img = document.getElementById('shelf-lightbox-img');
    if (img) img.src = shelfState.photoDataUrl;
    if (lb) lb.classList.add('active');
}

function closeShelfLightbox() {
    const lb = document.getElementById('shelf-photo-lightbox');
    if (lb) lb.classList.remove('active');
}

function setShelfLoadingProgress(percent, title, sub) {
    const bar = document.getElementById('shelf-progress-bar');
    const t = document.getElementById('shelf-loading-title');
    const s = document.getElementById('shelf-loading-sub');
    if (bar) bar.style.width = `${Math.max(5, Math.min(100, percent))}%`;
    if (t && title) t.textContent = title;
    if (s && sub !== undefined) s.textContent = sub;
}

function startShelfElapsedTimer() {
    stopShelfElapsedTimer();
    const start = Date.now();
    const el = document.getElementById('shelf-loading-elapsed');
    if (el) el.textContent = '経過時間: 0秒';
    shelfState.elapsedTimer = setInterval(() => {
        const sec = Math.floor((Date.now() - start) / 1000);
        if (el) el.textContent = `経過時間: ${sec}秒`;
    }, 1000);
}

function stopShelfElapsedTimer() {
    if (shelfState.elapsedTimer) {
        clearInterval(shelfState.elapsedTimer);
        shelfState.elapsedTimer = null;
    }
}

function cancelShelfAnalyze() {
    if (shelfState.abortController) {
        try { shelfState.abortController.abort(); } catch (e) { }
        shelfState.abortController = null;
    }
    stopShelfElapsedTimer();
    shelfState.analyzing = false;
    showShelfUploadStep();
    toast('解析をキャンセルしました');
}

async function analyzeShelfPhoto() {
    if (!shelfState.photoDataUrl || shelfState.analyzing) return;

    shelfState.analyzing = true;
    shelfState.abortController = new AbortController();
    const signal = shelfState.abortController.signal;

    showShelfError('');
    document.getElementById('shelf-step-upload').style.display = 'none';
    document.getElementById('shelf-step-review').style.display = 'none';
    document.getElementById('shelf-loading').style.display = 'flex';
    setShelfLoadingProgress(18, '1/2 AIが本棚の背表紙を読み取っています...', 'タイトル・著者・出版社を抽出中（通常5〜15秒）');
    startShelfElapsedTimer();

    try {
        // Step 1: Gemini Vision API で背表紙リスト抽出（最大55秒タイムアウト）
        const ocrRes = await callGAS('recognizeBookshelf', {
            base64: shelfState.photoDataUrl,
            mimeType: shelfState.photoMimeType || 'image/jpeg'
        }, { timeoutMs: 55000, signal });

        if (signal.aborted) return;

        if (!ocrRes || !ocrRes.success) {
            if (ocrRes && ocrRes.code === 'ABORTED') return;
            if (ocrRes && ocrRes.code === 'NO_API_KEY') {
                showShelfError(
                    `<b><i class="fas fa-key"></i> Gemini APIキーの初期設定が必要です</b>` +
                    `<ol>` +
                    `<li><a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener" style="color:#4338ca;font-weight:700">Google AI Studio</a> で無料の API キーを作成</li>` +
                    `<li>GAS エディタを開き、左メニューの <b>「プロジェクトの設定（歯車）」</b> → <b>「スクリプト プロパティ」</b> を開く</li>` +
                    `<li>プロパティ名 <code>GEMINI_API_KEY</code> に作成したキーを保存</li>` +
                    `<li>新しいデプロイ（または既存デプロイの更新）を行わなくても、プロパティ保存後すぐ利用できます</li>` +
                    `</ol>`
                );
            } else {
                showShelfError(`<b><i class="fas fa-exclamation-triangle"></i> 解析エラー:</b> ${escHtml((ocrRes && ocrRes.message) || '通信に失敗しました')}`);
            }
            stopShelfElapsedTimer();
            shelfState.analyzing = false;
            showShelfUploadStep();
            return;
        }

        const recognizedBooks = ocrRes.books || [];
        shelfState.modelUsed = ocrRes.model || '';

        if (recognizedBooks.length === 0) {
            showShelfError('<b><i class="fas fa-info-circle"></i> 本のタイトルを読み取れませんでした。</b><br>もう少し本棚に近づき、背表紙の文字が正面からはっきり写るように撮影してみてください。');
            stopShelfElapsedTimer();
            shelfState.analyzing = false;
            showShelfUploadStep();
            return;
        }

        // AI読取完了！即座に確認リストを表示し、書誌照合（Google Books直並列 → 必要分のみNDL補完）を裏で段階反映
        const newItems = recognizedBooks.map(rec => buildShelfItem(rec, [], true));
        shelfState.items = shelfState.items.concat(newItems);

        // ミニプレビューに最新写真を反映
        const mini = document.getElementById('shelf-mini-img');
        if (mini) {
            if (shelfState.photoPreviewable && shelfState.photoDataUrl) {
                mini.src = shelfState.photoDataUrl;
                mini.parentElement.style.display = 'block';
            } else {
                mini.parentElement.style.display = 'none';
            }
        }

        stopShelfElapsedTimer();
        shelfState.analyzing = false;
        shelfState.abortController = null;
        showShelfReviewStep();
        toast(`${newItems.length}冊を読み取りました（書誌情報を高速照合中...）`);

        // 非同期プログレッシブ書誌照合を開始（画面操作をブロックしない）
        enrichShelfItemsProgressively(newItems);
    } catch (err) {
        if (!signal.aborted) {
            console.error('analyzeShelfPhoto error:', err);
            showShelfError(`<b><i class="fas fa-exclamation-triangle"></i> エラー:</b> ${escHtml(err.toString())}`);
            stopShelfElapsedTimer();
            shelfState.analyzing = false;
            shelfState.abortController = null;
            showShelfUploadStep();
        }
    }
}

// ─── クライアント直接書誌照合（CiNii Books + OpenBD 並列超高速化） ───
function extractClientCoreTitle(title) {
    let t = String(title || '').trim();
    t = t.replace(/^(新版|新装版|改訂版|増補改訂版|改訂新版|増補版|決定版|完全版|文庫版|普及版)[\s　・：:／/]*/, '');
    const parts = t.split(/[\s　：:―—－~～]/).filter(s => s.length > 0);
    if (parts.length > 1 && parts[0].length >= 3) return parts[0];
    return t;
}

function clientBigramSim(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return (a.includes(b) || b.includes(a)) ? 0.6 : 0;
    const map = {};
    for (let i = 0; i < a.length - 1; i++) {
        const bg = a.slice(i, i + 2);
        map[bg] = (map[bg] || 0) + 1;
    }
    let inter = 0;
    for (let j = 0; j < b.length - 1; j++) {
        const bg = b.slice(j, j + 2);
        if (map[bg] > 0) { inter++; map[bg]--; }
    }
    return (2 * inter) / ((a.length - 1) + (b.length - 1));
}

function scoreClientCandidate(c, targetTitle, targetAuthor, targetPublisher) {
    const nt = normalizeBookKey(targetTitle);
    const ct = normalizeBookKey(c.title);
    const coreNt = normalizeBookKey(extractClientCoreTitle(targetTitle));
    let score = 0;
    if (nt && ct) {
        if (nt === ct) score += 100;
        else if (ct.startsWith(nt) || nt.startsWith(ct)) score += 78;
        else if (ct.includes(nt) || nt.includes(ct)) score += 58;
        else if (coreNt && coreNt.length >= 3 && (ct.startsWith(coreNt) || ct.includes(coreNt))) score += 50;
        score += Math.round(clientBigramSim(nt, ct) * 60);
    }
    if (targetAuthor && c.author) {
        const na = normalizeBookKey(targetAuthor);
        const ca = normalizeBookKey(c.author);
        if (na && ca && (ca.includes(na) || na.includes(ca))) score += 28;
        else score += Math.round(clientBigramSim(na, ca) * 15);
    }
    if (targetPublisher && c.publisher) {
        const np = normalizeBookKey(targetPublisher);
        const cp = normalizeBookKey(c.publisher);
        if (np && cp && (cp.includes(np) || np.includes(cp))) score += 12;
    }
    if (c.isbn) score += (c.isbn.length === 13 ? 18 : 14);
    if (c.publishedDate) score += 6;
    if (c.thumbnail) score += 5;
    if (c.ownerCount > 0) score += Math.min(8, Math.round(Math.log10(c.ownerCount + 1) * 3));
    return score;
}

function normalizeCandidateObj(c) {
    const pubMatch = String(c.publishedDate || '').match(/(19|20)\d{2}/);
    const rawPub = Array.isArray(c.publisher) ? c.publisher.join(' / ') : String(c.publisher || '');
    return {
        source: c.source || '',
        isbn: String(c.isbn || '').replace(/[^0-9Xx]/g, ''),
        title: String(c.title || '').trim(),
        author: cleanAuthorName(c.author || ''),
        publisher: rawPub.trim(),
        publishedDate: pubMatch ? pubMatch[0] : String(c.publishedDate || '').substring(0, 4),
        thumbnail: String(c.thumbnail || '').replace(/^http:/, 'https:'),
        description: String(c.description || '').trim(),
        ownerCount: Number(c.ownerCount || 0),
        score: c.score || 0
    };
}

function mergeClientCandidates(listA, listB, targetRec) {
    const byKey = new Map();
    const all = [...(listA || []), ...(listB || [])].map(normalizeCandidateObj).filter(c => c.title);
    all.forEach(c => {
        const key = c.isbn ? `isbn:${c.isbn}` : `t:${normalizeBookKey(c.title)}:${c.publishedDate || ''}`;
        if (!byKey.has(key)) {
            byKey.set(key, { ...c });
        } else {
            const ex = byKey.get(key);
            if (!ex.isbn && c.isbn) ex.isbn = c.isbn;
            if (!ex.author && c.author) ex.author = c.author;
            if (!ex.publisher && c.publisher) ex.publisher = c.publisher;
            if (!ex.publishedDate && c.publishedDate) ex.publishedDate = c.publishedDate;
            if (!ex.thumbnail && c.thumbnail) ex.thumbnail = c.thumbnail;
            if (!ex.description && c.description) ex.description = c.description;
            if (c.ownerCount > ex.ownerCount) ex.ownerCount = c.ownerCount;
            if (c.source && !ex.source.includes(c.source)) ex.source = ex.source ? `${ex.source} + ${c.source}` : c.source;
        }
    });
    const merged = Array.from(byKey.values());
    if (targetRec) {
        merged.forEach(c => {
            c.score = scoreClientCandidate(c, targetRec.title, targetRec.author, targetRec.publisher);
        });
        merged.sort((a, b) => b.score - a.score);
    }
    return merged.slice(0, 5);
}

function parseCiNiiItems(json) {
    const items = (json && json['@graph'] && json['@graph'][0] && json['@graph'][0].items) || [];
    return items.map(it => {
        let isbn13 = '';
        let isbn10 = '';
        const parts = Array.isArray(it['dcterms:hasPart']) ? it['dcterms:hasPart'] : [];
        parts.forEach(p => {
            const rawId = String((p && p['@id']) || p || '');
            const m = rawId.match(/urn:isbn:([0-9Xx-]+)/i);
            if (m) {
                const clean = m[1].replace(/[^0-9Xx]/g, '');
                if (clean.length === 13 && !isbn13) isbn13 = clean;
                else if (clean.length === 10 && !isbn10) isbn10 = clean;
            }
        });
        const isbn = isbn13 || isbn10;
        const pub = Array.isArray(it['dc:publisher']) ? it['dc:publisher'].join(' / ') : (it['dc:publisher'] || '');
        const dateStr = it['dc:date'] || it['prism:publicationDate'] || '';
        return normalizeCandidateObj({
            source: 'CiNii',
            isbn,
            title: it.title || '',
            author: it['dc:creator'] || '',
            publisher: pub,
            publishedDate: dateStr,
            thumbnail: '',
            description: '',
            ownerCount: Number(it['cinii:ownerCount'] || 0)
        });
    }).filter(x => x.title);
}

async function fetchCiNiiSingle(paramsObj) {
    const qs = new URLSearchParams({ format: 'json', count: '8', sortorder: '1', ...paramsObj });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    try {
        const res = await fetch(`https://ci.nii.ac.jp/books/opensearch/search?${qs.toString()}`, { signal: ctrl.signal });
        if (!res.ok) return [];
        const json = await res.json();
        return parseCiNiiItems(json);
    } catch (e) {
        return [];
    } finally {
        clearTimeout(timer);
    }
}

async function fetchCiNiiBooksClient(title, author) {
    const cleanTitle = String(title || '').trim();
    const cleanAuthor = String(author || '').trim();
    if (!cleanTitle) return [];

    // 1. タイトル（＋あれば著者）で検索（通常 50〜350ms で返却）
    const p1 = { title: cleanTitle };
    if (cleanAuthor) p1.author = cleanAuthor;
    let results = await fetchCiNiiSingle(p1);

    // 2. ヒットが少ない・ISBNなしの場合はコアタイトル（新版・副題除去）＆著者なしでも検索
    const hasIsbn = results.some(r => r.isbn);
    if (results.length === 0 || !hasIsbn) {
        const core = extractClientCoreTitle(cleanTitle);
        const fallbackCalls = [];
        if (cleanAuthor) fallbackCalls.push(fetchCiNiiSingle({ title: core }));
        else if (core !== cleanTitle) fallbackCalls.push(fetchCiNiiSingle({ title: core }));
        if (fallbackCalls.length === 0) {
            fallbackCalls.push(fetchCiNiiSingle({ q: `${core}${cleanAuthor ? ' ' + cleanAuthor : ''}` }));
        }
        const extra = (await Promise.all(fallbackCalls)).flat();
        results = results.concat(extra);
    }
    return results;
}

async function enrichWithOpenBDClient(candidates) {
    const isbns = [...new Set(
        candidates
            .filter(c => c.isbn && (!c.thumbnail || !c.publishedDate || !c.publisher || !c.description))
            .map(c => c.isbn)
    )].slice(0, 20);
    if (!isbns.length) return;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
        const res = await fetch(`https://api.openbd.jp/v1/get?isbn=${isbns.join(',')}`, { signal: ctrl.signal });
        if (!res.ok) return;
        const arr = await res.json();
        const map = {};
        (arr || []).forEach(item => {
            if (!item || !item.summary) return;
            const s = item.summary;
            let desc = '';
            try {
                const texts = item.onix && item.onix.CollateralDetail && item.onix.CollateralDetail.TextContent;
                if (texts && texts.length) desc = texts[0].Text || '';
            } catch (e) { }
            const ym = String(s.pubdate || '').match(/(19|20)\d{2}/);
            map[String(s.isbn || '').replace(/[^0-9Xx]/g, '')] = {
                cover: (s.cover || '').replace(/^http:/, 'https:'),
                publisher: s.publisher || '',
                pubdate: ym ? ym[0] : '',
                description: desc
            };
        });
        candidates.forEach(c => {
            const info = map[c.isbn];
            if (info) {
                if (!c.thumbnail && info.cover) c.thumbnail = info.cover;
                if (!c.publisher && info.publisher) c.publisher = info.publisher;
                if (!c.publishedDate && info.pubdate) c.publishedDate = info.pubdate;
                if (!c.description && info.description) c.description = info.description;
            }
            if (!c.thumbnail && c.isbn && /^(978|979)\d{10}$/.test(c.isbn)) {
                c.thumbnail = `https://ndlsearch.ndl.go.jp/thumbnail/${c.isbn}.jpg`;
            }
        });
    } catch (e) {
        // 補完失敗は無視して続行
    } finally {
        clearTimeout(timer);
    }
}

function applyBestCandidateToShelfItem(item, candidates, keepEditingState) {
    const merged = mergeClientCandidates(item.candidates, candidates, item.recognized);
    item.candidates = merged;
    if (item.userTouched) return; // 手動編集済みなら入力内容を上書きしない

    const hasStrongMatch = merged.length > 0 && merged[0].score >= 45;
    if (hasStrongMatch) {
        item.selectedCandidateIdx = 0;
        item.data = { ...merged[0] };
        const dups = findExistingDuplicates(item.data.isbn, item.data.title);
        item.checked = dups.length === 0 && Boolean(item.data.title);
        if (!keepEditingState) item.editing = false;
    } else if (!keepEditingState) {
        item.editing = false;
    }
}

async function enrichShelfItemsProgressively(targetItems) {
    if (!targetItems || !targetItems.length) return;

    try {
        // Pass 1: ブラウザから直接 CiNii Books を全冊一斉並列検索（約 0.3〜0.8秒・CORS対応・429なし）
        const ciniiLists = await Promise.all(
            targetItems.map(it => fetchCiNiiBooksClient(it.recognized.title, it.recognized.author))
        );

        // 見つかった全候補を OpenBD で1回まとめて表紙・説明・発行年補完（約 0.2秒）
        const flatCiNii = ciniiLists.flat();
        await enrichWithOpenBDClient(flatCiNii);

        // 結果を即反映し、ISBN＋発行年が取れた本はこの瞬間に確定完了！
        const needNdlItems = [];
        targetItems.forEach((it, idx) => {
            if (!shelfState.items.includes(it)) return;
            applyBestCandidateToShelfItem(it, ciniiLists[idx], true);
            const top = it.candidates[0];
            const isComplete = Boolean(top && top.score >= 45 && top.isbn);
            if (isComplete) {
                it.searching = false;
            } else {
                needNdlItems.push(it);
            }
        });
        renderShelfList();

        // Pass 2: CiNii で ISBN が取れなかった本だけ、NDL の 429/ハングを避けて1冊ずつ安全に補完（最大3冊）
        const fallbackTargets = needNdlItems.slice(0, 3);
        for (const it of fallbackTargets) {
            if (!shelfState.items.includes(it)) continue;
            const ndlRes = await callGAS('searchBooksByTitlesBulk', {
                items: [{
                    title: it.recognized.title,
                    author: it.recognized.author,
                    publisher: it.recognized.publisher,
                    confidence: it.recognized.confidence
                }],
                ndlOnly: true
            }, { timeoutMs: 18000 });

            const cands = (ndlRes && ndlRes.success && ndlRes.results && ndlRes.results[0])
                ? (ndlRes.results[0].candidates || []) : [];
            if (cands.length > 0) {
                applyBestCandidateToShelfItem(it, cands, false);
            }
            it.searching = false;
            renderShelfList();
        }
    } catch (err) {
        console.warn('enrichShelfItemsProgressively error:', err);
    } finally {
        // 途中で失敗・スキップされた項目も検索中スピナーを確実に解除
        targetItems.forEach(it => { it.searching = false; });
        renderShelfList();
    }
}

function buildShelfItem(recognized, candidates, isPendingLookup = false) {
    const rec = {
        title: (recognized && recognized.title) || '',
        author: cleanAuthorName((recognized && recognized.author) || ''),
        publisher: (recognized && recognized.publisher) || '',
        confidence: (recognized && recognized.confidence) || 'medium'
    };

    const cleanCands = (candidates || []).map(normalizeCandidateObj);

    // スコア45以上の最有力候補があれば自動採用、なければ認識結果をベースにする
    const hasStrongMatch = cleanCands.length > 0 && cleanCands[0].score >= 45;
    const selectedIdx = hasStrongMatch ? 0 : -1;
    const data = selectedIdx >= 0
        ? { ...cleanCands[0] }
        : {
            isbn: '',
            title: rec.title,
            author: rec.author,
            publisher: rec.publisher,
            publishedDate: '',
            thumbnail: '',
            description: ''
        };

    const dups = findExistingDuplicates(data.isbn, data.title);

    return {
        uid: 'sh_' + (shelfState.uidSeq++),
        checked: dups.length === 0 && Boolean(data.title),
        copies: 1,
        recognized: rec,
        candidates: cleanCands,
        selectedCandidateIdx: selectedIdx,
        data,
        searchQuery: rec.title,
        editing: !isPendingLookup && !hasStrongMatch,
        searching: Boolean(isPendingLookup),
        userTouched: false
    };
}

function renderShelfList() {
    const listEl = document.getElementById('shelf-book-list');
    if (!listEl) return;

    if (!shelfState.items.length) {
        listEl.innerHTML = '<div style="text-align:center;color:var(--muted);padding:28px;font-size:.86rem">候補リストが空です。「別の写真を追加」または「1冊手動追加」から追加してください。</div>';
        updateShelfSummaryUI();
        return;
    }

    listEl.innerHTML = '';
    shelfState.items.forEach(item => {
        const dups = findExistingDuplicates(item.data.isbn, item.data.title);
        const isDup = dups.length > 0;
        const confMap = {
            high: { cls: 'shelf-badge-high', label: '認識: 高' },
            medium: { cls: 'shelf-badge-medium', label: '認識: 中' },
            low: { cls: 'shelf-badge-low', label: '認識: 要確認' },
            manual: { cls: 'shelf-badge-src', label: '手動追加' }
        };
        const conf = confMap[item.recognized.confidence] || confMap.medium;
        const matchedSource = item.selectedCandidateIdx >= 0 && item.candidates[item.selectedCandidateIdx]
            ? item.candidates[item.selectedCandidateIdx].source : '';

        const card = document.createElement('div');
        card.className = `shelf-item ${item.checked ? 'selected' : 'unchecked'} ${isDup ? 'is-dup' : ''}`;

        const thumbHtml = item.data.thumbnail
            ? `<img src="${escHtml(item.data.thumbnail)}" class="shelf-item-thumb" alt="表紙" onerror="this.style.display='none'">`
            : `<div class="shelf-item-thumb-ph"><i class="fas fa-book"></i></div>`;

        let badgesHtml = `<span class="shelf-badge ${conf.cls}">${conf.label}</span>`;
        if (item.searching) {
            badgesHtml += `<span class="shelf-badge shelf-badge-searching"><i class="fas fa-circle-notch fa-spin"></i> 書誌・ISBN照合中...</span>`;
        } else if (matchedSource) {
            badgesHtml += `<span class="shelf-badge shelf-badge-src"><i class="fas fa-check"></i> ${escHtml(matchedSource)}</span>`;
        } else {
            badgesHtml += `<span class="shelf-badge shelf-badge-nomatch">書誌未一致（認識テキスト使用）</span>`;
        }
        if (isDup) {
            badgesHtml += `<span class="shelf-badge shelf-badge-dup"><i class="fas fa-exclamation-triangle"></i> 既に${dups.length}冊登録済</span>`;
        }

        const metaParts = [
            item.data.author || '著者不明',
            item.data.publisher,
            item.data.publishedDate ? `${item.data.publishedDate}年` : '',
            item.data.isbn ? `ISBN: ${item.data.isbn}` : ''
        ].filter(Boolean);

        // 候補切り替えセレクト
        let candOptions = `<option value="-1" ${item.selectedCandidateIdx === -1 ? 'selected' : ''}>✏️ 認識テキスト / 手動入力を使用</option>`;
        item.candidates.forEach((c, ci) => {
            const label = `${c.title}${c.author ? ' / ' + c.author : ''}${c.publishedDate ? ' (' + c.publishedDate + ')' : ''}${c.isbn ? ' [ISBN有]' : ''}`;
            candOptions += `<option value="${ci}" ${item.selectedCandidateIdx === ci ? 'selected' : ''}>候補${ci + 1}: ${escHtml(label.substring(0, 65))}</option>`;
        });

        const recognizedLine = item.recognized.title && item.recognized.title !== item.data.title
            ? `<div class="shelf-item-recognized"><i class="fas fa-eye"></i> AI読取: ${escHtml(item.recognized.title)}${item.recognized.author ? ' / ' + escHtml(item.recognized.author) : ''}</div>`
            : '';

        const drawerHtml = item.editing ? `
            <div class="shelf-edit-drawer">
                <div class="shelf-research-row">
                    <input type="text" id="shelf-q-${item.uid}" value="${escHtml(item.searchQuery || item.data.title)}"
                        placeholder="タイトルを修正して書誌を再検索..."
                        oninput="updateShelfQuery('${item.uid}', this.value)"
                        onkeydown="if(event.key==='Enter'){event.preventDefault();researchShelfItem('${item.uid}');}">
                    <button type="button" class="btn btn-primary shelf-mini-action" onclick="researchShelfItem('${item.uid}')" ${item.searching ? 'disabled' : ''}>
                        <i class="fas ${item.searching ? 'fa-spinner fa-spin' : 'fa-search'}"></i>&nbsp;再検索
                    </button>
                </div>
                <div class="shelf-edit-grid">
                    <div class="shelf-edit-field full">
                        <label>タイトル（必須）</label>
                        <input type="text" value="${escHtml(item.data.title)}" oninput="updateShelfField('${item.uid}','title',this.value)">
                    </div>
                    <div class="shelf-edit-field">
                        <label>著者</label>
                        <input type="text" value="${escHtml(item.data.author)}" oninput="updateShelfField('${item.uid}','author',this.value)">
                    </div>
                    <div class="shelf-edit-field">
                        <label>出版社</label>
                        <input type="text" value="${escHtml(item.data.publisher)}" oninput="updateShelfField('${item.uid}','publisher',this.value)">
                    </div>
                    <div class="shelf-edit-field">
                        <label>発行年</label>
                        <input type="text" value="${escHtml(item.data.publishedDate)}" placeholder="例: 2024" oninput="updateShelfField('${item.uid}','publishedDate',this.value)">
                    </div>
                    <div class="shelf-edit-field">
                        <label>ISBN</label>
                        <input type="text" value="${escHtml(item.data.isbn)}" placeholder="978..." oninput="updateShelfField('${item.uid}','isbn',this.value)">
                    </div>
                </div>
            </div>
        ` : '';

        card.innerHTML = `
            <div class="shelf-item-head">
                <input type="checkbox" class="shelf-item-check" ${item.checked ? 'checked' : ''} onchange="toggleShelfItemCheck('${item.uid}', this.checked)">
                ${thumbHtml}
                <div class="shelf-item-body">
                    <div class="shelf-item-badges">${badgesHtml}</div>
                    <div class="shelf-item-title">${escHtml(item.data.title || '（タイトル未入力）')}</div>
                    <div class="shelf-item-meta">${escHtml(metaParts.join(' ／ '))}</div>
                    ${recognizedLine}
                </div>
                <div class="shelf-item-right">
                    <button type="button" class="shelf-del-btn" onclick="removeShelfItem('${item.uid}')" title="候補から削除">&times;</button>
                    <div class="shelf-copies-mini" title="登録冊数">
                        <button type="button" onclick="changeShelfCopies('${item.uid}', -1)">−</button>
                        <span>${item.copies}冊</span>
                        <button type="button" onclick="changeShelfCopies('${item.uid}', 1)">＋</button>
                    </div>
                </div>
            </div>
            <div class="shelf-item-controls">
                <select class="shelf-cand-select" onchange="selectShelfCandidate('${item.uid}', this.value)">
                    ${candOptions}
                </select>
                <button type="button" class="btn btn-outline shelf-mini-action" onclick="toggleShelfEdit('${item.uid}')">
                    <i class="fas ${item.editing ? 'fa-chevron-up' : 'fa-pen'}"></i>&nbsp;${item.editing ? '閉じる' : '修正・再検索'}
                </button>
            </div>
            ${drawerHtml}
        `;
        listEl.appendChild(card);
    });

    updateShelfSummaryUI();
}

function updateShelfSummaryUI() {
    const totalItems = shelfState.items.length;
    const selectedItems = shelfState.items.filter(it => it.checked && String(it.data.title || '').trim());
    const totalCopies = selectedItems.reduce((acc, it) => acc + (it.copies || 1), 0);
    const dupCount = shelfState.items.filter(it => findExistingDuplicates(it.data.isbn, it.data.title).length > 0).length;

    const sumEl = document.getElementById('shelf-review-summary');
    if (sumEl) {
        sumEl.textContent = `${totalItems}冊を検出（${selectedItems.length}件・計${totalCopies}冊を選択中）`;
    }

    const selectAllEl = document.getElementById('shelf-select-all');
    if (selectAllEl) {
        selectAllEl.checked = totalItems > 0 && selectedItems.length === totalItems;
        selectAllEl.indeterminate = selectedItems.length > 0 && selectedItems.length < totalItems;
    }

    const dupEl = document.getElementById('shelf-dup-notice');
    if (dupEl) {
        if (dupCount > 0) {
            dupEl.innerHTML = `<i class="fas fa-exclamation-triangle"></i> ${dupCount}件は既に登録済み（初期チェックOFF）`;
            dupEl.style.display = 'inline-block';
        } else {
            dupEl.style.display = 'none';
        }
    }

    const regBtn = document.getElementById('shelf-register-btn');
    if (regBtn) {
        regBtn.disabled = totalCopies === 0;
        regBtn.innerHTML = `<i class="fas fa-check-circle"></i>&nbsp;選択した ${totalCopies} 冊を登録する`;
    }
}

function toggleShelfSelectAll(checked) {
    shelfState.items.forEach(it => { it.checked = Boolean(checked); });
    renderShelfList();
}

function toggleShelfItemCheck(uid, checked) {
    const it = shelfState.items.find(x => x.uid === uid);
    if (!it) return;
    it.checked = Boolean(checked);
    renderShelfList();
}

function changeShelfCopies(uid, delta) {
    const it = shelfState.items.find(x => x.uid === uid);
    if (!it) return;
    it.copies = Math.max(1, Math.min(20, (it.copies || 1) + delta));
    renderShelfList();
}

function removeShelfItem(uid) {
    shelfState.items = shelfState.items.filter(x => x.uid !== uid);
    renderShelfList();
}

function toggleShelfEdit(uid) {
    const it = shelfState.items.find(x => x.uid === uid);
    if (!it) return;
    it.editing = !it.editing;
    renderShelfList();
}

function updateShelfQuery(uid, val) {
    const it = shelfState.items.find(x => x.uid === uid);
    if (it) it.searchQuery = val;
}

function updateShelfField(uid, field, val) {
    const it = shelfState.items.find(x => x.uid === uid);
    if (!it) return;
    it.userTouched = true;
    it.data[field] = val;
    if (field === 'title') {
        it.searchQuery = val;
    }
    updateShelfSummaryUI();
}

function selectShelfCandidate(uid, idxStr) {
    const it = shelfState.items.find(x => x.uid === uid);
    if (!it) return;
    it.userTouched = true;
    const idx = parseInt(idxStr, 10);
    it.selectedCandidateIdx = idx;
    if (idx >= 0 && it.candidates[idx]) {
        it.data = { ...it.candidates[idx] };
    } else {
        it.data = {
            isbn: '',
            title: it.recognized.title || it.data.title || '',
            author: it.recognized.author || '',
            publisher: it.recognized.publisher || '',
            publishedDate: '',
            thumbnail: '',
            description: ''
        };
    }
    const dups = findExistingDuplicates(it.data.isbn, it.data.title);
    if (dups.length > 0) it.checked = false;
    renderShelfList();
}

async function researchShelfItem(uid) {
    const it = shelfState.items.find(x => x.uid === uid);
    if (!it || it.searching) return;
    const q = String(it.searchQuery || it.data.title || '').trim();
    if (!q) {
        toast('検索するタイトルを入力してください');
        return;
    }
    it.searching = true;
    renderShelfList();

    // ブラウザ直接CiNii Books（超高速）でまず検索し、見つからなければNDLにも補完問い合わせ
    let ciniiCands = await fetchCiNiiBooksClient(q, '');
    await enrichWithOpenBDClient(ciniiCands);

    let ndlCands = [];
    if (!ciniiCands.some(c => c.isbn)) {
        const ndlRes = await callGAS('searchBooksByTitlesBulk', { items: [{ title: q }], ndlOnly: true }, { timeoutMs: 18000 });
        ndlCands = (ndlRes && ndlRes.success && ndlRes.results && ndlRes.results[0])
            ? (ndlRes.results[0].candidates || []) : [];
    }

    it.searching = false;
    const merged = mergeClientCandidates(ciniiCands, ndlCands, { title: q, author: '', publisher: '' });

    if (merged.length > 0) {
        it.candidates = merged;
        it.selectedCandidateIdx = 0;
        it.data = { ...merged[0] };
        it.userTouched = true;
        const dups = findExistingDuplicates(it.data.isbn, it.data.title);
        it.checked = dups.length === 0;
        toast(`${merged.length}件の候補が見つかりました`);
    } else {
        toast('該当する書誌が見つかりませんでした。手動入力のまま登録できます');
    }
    renderShelfList();
}

function addManualShelfRow() {
    const newItem = {
        uid: 'sh_' + (shelfState.uidSeq++),
        checked: true,
        copies: 1,
        recognized: { title: '', author: '', publisher: '', confidence: 'manual' },
        candidates: [],
        selectedCandidateIdx: -1,
        data: { isbn: '', title: '', author: '', publisher: '', publishedDate: '', thumbnail: '', description: '' },
        searchQuery: '',
        editing: true,
        searching: false
    };
    shelfState.items.unshift(newItem);
    renderShelfList();
    setTimeout(() => {
        const inp = document.getElementById(`shelf-q-${newItem.uid}`);
        if (inp) inp.focus();
    }, 50);
}

async function saveShelfBooks() {
    const selected = shelfState.items.filter(it => it.checked && String(it.data.title || '').trim());
    if (!selected.length) {
        toast('登録する本を1冊以上選択してください');
        return;
    }

    const booksPayload = [];
    selected.forEach(it => {
        const count = Math.max(1, it.copies || 1);
        for (let c = 0; c < count; c++) {
            booksPayload.push({
                isbn: String(it.data.isbn || '').trim(),
                title: String(it.data.title || '').trim(),
                author: cleanAuthorName(it.data.author || ''),
                publisher: String(it.data.publisher || '').trim(),
                publishedDate: String(it.data.publishedDate || '').trim(),
                thumbnail: String(it.data.thumbnail || '').trim(),
                description: String(it.data.description || '').trim()
            });
        }
    });

    const btn = document.getElementById('shelf-register-btn');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i>&nbsp;${booksPayload.length}冊を登録中...`;
    }
    setShelfStepIndicator(3);

    const res = await callGAS('addBooksBulk', booksPayload);
    if (res && res.success) {
        toast(`${booksPayload.length}冊を蔵書に登録しました！`);
        shelfState.items = [];
        resetShelfPhoto();
        clearCache();
        closeShelfModal();
        await fetchData(true);
    } else {
        alert('登録に失敗しました: ' + ((res && res.message) || '不明なエラー'));
        setShelfStepIndicator(2);
        updateShelfSummaryUI();
    }
}

// ========================================
// 📱 PWA (Service Worker 登録 & アプリインストール対応)
// ========================================
let deferredInstallPrompt = null;

function isStandalonePWA() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function isIOSDevice() {
    return /iphone|ipad|ipod/i.test(window.navigator.userAgent || '');
}

function initPWA() {
    // Service Worker 登録（HTTPS / localhost 環境のみ）
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('./sw.js')
                .then((reg) => console.log('[PWA] Service Worker registered:', reg.scope))
                .catch((err) => console.warn('[PWA] Service Worker registration failed:', err));
        });
    }

    const installBtn = document.getElementById('pwa-install-btn');

    // Chrome / Edge / Android のインストールプロンプトを捕捉
    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        if (installBtn && !isStandalonePWA()) {
            installBtn.style.display = 'inline-flex';
        }
    });

    // インストール完了時
    window.addEventListener('appinstalled', () => {
        deferredInstallPrompt = null;
        if (installBtn) installBtn.style.display = 'none';
        toast('アプリをホーム画面に追加しました！');
    });

    // iOS Safari で未インストールの場合も案内ボタンを表示
    if (installBtn && isIOSDevice() && !isStandalonePWA()) {
        installBtn.style.display = 'inline-flex';
    }
}

async function installPWA() {
    if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
            toast('ホーム画面に追加しています...');
        }
        deferredInstallPrompt = null;
        return;
    }
    if (isIOSDevice()) {
        alert('【iPhone / iPad でホーム画面に追加する方法】\n\n1. Safari 画面下部の「共有」ボタン（□に↑のアイコン）をタップ\n2. メニュー内の「ホーム画面に追加」を選択\n3. 右上の「追加」をタップするとアプリアイコンが作成されます');
    } else {
        alert('ブラウザのメニュー（︙ など）から「アプリをインストール」または「ホーム画面に追加」を選択してください。');
    }
}

window.addEventListener('DOMContentLoaded', initPWA);
