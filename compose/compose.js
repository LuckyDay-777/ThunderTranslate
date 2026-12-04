/**
 * compose.js - Thunderbird メール作成・返信画面用翻訳スクリプト
 * <html> 直下の Closed Shadow DOM に言語選択ポップアップおよびトースト通知を描画し、
 * 選択テキストの直下に空行を挟んで翻訳テキストを挿入します。
 */

(() => {
  if (window.__thunderTranslateComposeLoaded) {
    return;
  }
  window.__thunderTranslateComposeLoaded = true;

  const extApi = typeof messenger !== 'undefined' ? messenger : browser;

  const DEFAULT_COMPOSE_LANGUAGES_JA = [
    'English',
    'Japanese',
    'Chinese',
    'French',
    'German',
    'Italian',
    'Korean'
  ];

  const DEFAULT_COMPOSE_LANGUAGES_OTHER = [
    'Japanese',
    'English',
    'Chinese',
    'French',
    'German',
    'Italian',
    'Korean'
  ];

  let shortcutEnabled = true;
  let shortcutKey = 't';

  // ポップアップ状態管理
  let popupHost = null;
  let toastHost = null;
  let toastTimerId = null;

  let isPopupOpen = false;
  let isTranslating = false;
  let isPinModalOpen = false;
  let activeRequestId = null;
  let savedRange = null;
  let savedText = '';
  let lastCommandTimestamp = 0;

  // ポップアップ内コントロール参照
  let uiRefs = null;

  function getMsg(key, fallback = '') {
    try {
      if (typeof I18n !== 'undefined' && I18n.getMessage) {
        const msg = I18n.getMessage(key);
        if (msg) return msg;
      }
    } catch (_) {}
    return fallback || key;
  }

  function getDefaultComposeLanguages() {
    try {
      if (typeof I18n !== 'undefined' && I18n.getActiveLanguage) {
        return I18n.getActiveLanguage() === 'ja'
          ? [...DEFAULT_COMPOSE_LANGUAGES_JA]
          : [...DEFAULT_COMPOSE_LANGUAGES_OTHER];
      }
    } catch (_) {}
    return [...DEFAULT_COMPOSE_LANGUAGES_JA];
  }

  async function loadComposeTargetLanguages() {
    try {
      if (typeof I18n !== 'undefined' && I18n.init) {
        await I18n.init().catch(() => {});
      }
      const data = await extApi.storage.local.get('composeTargetLanguages');
      if (Array.isArray(data && data.composeTargetLanguages)) {
        const cleaned = data.composeTargetLanguages
          .map((item) => (typeof item === 'string' ? item.trim() : ''))
          .filter(Boolean);
        if (cleaned.length > 0) {
          return cleaned;
        }
      }
    } catch (_) {}
    return getDefaultComposeLanguages();
  }

  async function loadShortcutSettings() {
    try {
      const data = await extApi.storage.local.get(['shortcutEnabled', 'shortcutKey']);
      if (data) {
        shortcutEnabled = data.shortcutEnabled !== false;
        if (typeof data.shortcutKey === 'string' && data.shortcutKey.trim().length > 0) {
          shortcutKey = data.shortcutKey.trim().toLowerCase();
        } else {
          shortcutKey = 't';
        }
      }
    } catch (_) {}
  }

  loadShortcutSettings();

  if (extApi.storage && extApi.storage.onChanged) {
    extApi.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (changes.shortcutEnabled) {
        shortcutEnabled = changes.shortcutEnabled.newValue !== false;
      }
      if (changes.shortcutKey) {
        const val = changes.shortcutKey.newValue;
        shortcutKey = (typeof val === 'string' && val.trim().length > 0) ? val.trim().toLowerCase() : 't';
      }
      if (changes.uiLanguage && typeof I18n !== 'undefined' && I18n.init) {
        I18n.init().catch(() => {});
      }
    });
  }

  /* ----------------------------------------------------
   * トースト通知 (<html> 直下 + Closed Shadow DOM)
   * ---------------------------------------------------- */
  function removeToast() {
    if (toastTimerId !== null) {
      clearTimeout(toastTimerId);
      toastTimerId = null;
    }
    if (toastHost && toastHost.parentNode) {
      toastHost.parentNode.removeChild(toastHost);
    }
    toastHost = null;
  }

  function showToast(message, isError = true) {
    removeToast();
    if (!message || !document.documentElement) return;

    const host = document.createElement('div');
    host.setAttribute('data-tt-compose-toast', '1');
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
      }
      .tt-toast {
        position: fixed;
        top: 16px;
        right: 16px;
        z-index: 2147483647;
        max-width: 380px;
        padding: 10px 14px;
        border-radius: 8px;
        font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        font-size: 13px;
        line-height: 1.45;
        color: #ffffff;
        background: ${isError ? '#c62828' : '#1e293b'};
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28);
        word-break: break-word;
        pointer-events: auto;
      }
    `;
    shadow.appendChild(style);

    const box = document.createElement('div');
    box.className = 'tt-toast';
    box.setAttribute('role', 'alert');
    box.textContent = message;
    box.addEventListener('click', () => removeToast());
    shadow.appendChild(box);

    document.documentElement.appendChild(host);
    toastHost = host;

    toastTimerId = setTimeout(() => {
      removeToast();
    }, 5000);
  }

  /* ----------------------------------------------------
   * 翻訳テキストの直下挿入 (空行を挟む・Undo 対応)
   * ---------------------------------------------------- */
  function insertTranslatedTextBelowSelection(translatedText) {
    const normalized = String(translatedText || '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .trim();
    if (!normalized) {
      return false;
    }

    const rangeToUse = savedRange ? savedRange.cloneRange() : null;
    if (!rangeToUse) {
      return false;
    }

    try {
      // 選択範囲の末尾にカーソルを移動
      rangeToUse.collapse(false);

      if (document.body && typeof document.body.focus === 'function') {
        document.body.focus();
      }

      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(rangeToUse);
      }

      // 空行を挟んで挿入（Gecko エディタの Undo スタックと HTML/プレーンテキスト両モードに対応）
      const textToInsert = `\n\n${normalized}`;
      let inserted = false;
      try {
        if (typeof document.execCommand === 'function') {
          inserted = document.execCommand('insertText', false, textToInsert);
        }
      } catch (_) {
        inserted = false;
      }

      if (inserted) {
        return true;
      }

      // フォールバック: DOM Range API で直接挿入
      const frag = document.createDocumentFragment();
      frag.appendChild(document.createElement('br'));
      frag.appendChild(document.createElement('br'));
      const lines = normalized.split('\n');
      lines.forEach((line, idx) => {
        if (idx > 0) {
          frag.appendChild(document.createElement('br'));
        }
        frag.appendChild(document.createTextNode(line));
      });

      const lastNode = frag.lastChild;
      rangeToUse.insertNode(frag);
      if (lastNode && sel) {
        const afterRange = document.createRange();
        afterRange.setStartAfter(lastNode);
        afterRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(afterRange);
      }
      return true;
    } catch (e) {
      console.error('[ThunderTranslate] Failed to insert translated text:', e);
      return false;
    }
  }

  /* ----------------------------------------------------
   * ポップアップのクローズ・強制クリーンアップ
   * ---------------------------------------------------- */
  function sendAbortToBackground(requestId) {
    if (!requestId) return;
    try {
      extApi.runtime.sendMessage({
        action: 'ABORT_COMPOSE_TRANSLATION',
        requestId
      }).catch(() => {});
    } catch (_) {}
  }

  function closePopup(options = {}) {
    const { abortActive = false, restoreFocus = true } = options;

    if (abortActive && activeRequestId) {
      sendAbortToBackground(activeRequestId);
    }

    activeRequestId = null;
    isTranslating = false;
    isPinModalOpen = false;
    isPopupOpen = false;
    uiRefs = null;

    if (popupHost && popupHost.parentNode) {
      popupHost.parentNode.removeChild(popupHost);
    }
    popupHost = null;

    window.removeEventListener('keydown', handleGlobalKeyDownWhileOpen, true);
    window.removeEventListener('focusin', handleGlobalFocusInWhileOpen, true);

    if (restoreFocus && document.body && typeof document.body.focus === 'function') {
      try {
        document.body.focus();
      } catch (_) {}
    }
  }

  function cleanupAllComposeUi() {
    closePopup({ abortActive: true, restoreFocus: false });
    removeToast();
    savedRange = null;
    savedText = '';
  }

  /* ----------------------------------------------------
   * ポップアップ表示中のフォーカス維持・キーブロック
   * ---------------------------------------------------- */
  function focusPopupPrimaryControl() {
    if (!uiRefs) return;
    if (isPinModalOpen && uiRefs.pinInput) {
      uiRefs.pinInput.focus();
      return;
    }
    if (isTranslating && uiRefs.actionBtn) {
      uiRefs.actionBtn.focus();
      return;
    }
    if (uiRefs.selectEl) {
      uiRefs.selectEl.focus();
    }
  }

  function handleGlobalFocusInWhileOpen(e) {
    if (!isPopupOpen || !popupHost) return;
    if (e.target !== popupHost) {
      focusPopupPrimaryControl();
    }
  }

  function handleGlobalKeyDownWhileOpen(e) {
    if (!isPopupOpen) return;

    // ポップアップ内の要素へのイベントはそのまま降下させる（Shadow DOM 内の入力・select を正常動作させる）
    if (popupHost && e.target === popupHost) {
      return;
    }

    // ポップアップ外（本文側）へのキー入力は完全にブロック
    e.preventDefault();
    e.stopPropagation();

    if (e.key === 'Escape') {
      closePopup({ abortActive: true, restoreFocus: true });
      return;
    }

    if (e.key === 'Enter' && !isPinModalOpen && !isTranslating) {
      triggerComposeTranslation();
      return;
    }

    focusPopupPrimaryControl();
  }

  /* ----------------------------------------------------
   * 翻訳実行・PIN解除フロー
   * ---------------------------------------------------- */
  function setTranslatingUiState(translating) {
    isTranslating = translating;
    if (!uiRefs) return;

    if (translating) {
      uiRefs.selectEl.disabled = true;
      uiRefs.statusRow.style.display = 'flex';
      uiRefs.actionBtn.textContent = getMsg('composeBtnAbort', '中断');
      uiRefs.actionBtn.classList.add('is-abort');
      uiRefs.closeBtn.style.display = 'none';
      uiRefs.actionBtn.focus();
    } else {
      uiRefs.selectEl.disabled = false;
      uiRefs.statusRow.style.display = 'none';
      uiRefs.actionBtn.textContent = getMsg('composeBtnTranslate', '翻訳');
      uiRefs.actionBtn.classList.remove('is-abort');
      uiRefs.closeBtn.style.display = '';
      uiRefs.selectEl.focus();
    }
  }

  function showPinView(messageText) {
    if (!uiRefs) return;
    isPinModalOpen = true;
    uiRefs.mainView.style.display = 'none';
    uiRefs.pinView.style.display = 'block';
    uiRefs.pinDesc.textContent = messageText || getMsg('pinModalDesc', 'API キーを復号するための PIN を入力してください。');
    uiRefs.pinError.textContent = '';
    uiRefs.pinError.style.display = 'none';
    uiRefs.pinInput.value = '';
    setTimeout(() => {
      if (uiRefs && uiRefs.pinInput) {
        uiRefs.pinInput.focus();
      }
    }, 0);
  }

  function hidePinView() {
    if (!uiRefs) return;
    isPinModalOpen = false;
    uiRefs.pinView.style.display = 'none';
    uiRefs.mainView.style.display = 'block';
  }

  async function triggerComposeTranslation(pinValue = null) {
    if (!isPopupOpen || !uiRefs) return;
    if (isTranslating) return;

    const targetLanguage = uiRefs.selectEl.value;
    if (!targetLanguage || !savedText) {
      showToast(getMsg('composeErrEmptySelection', '翻訳するテキストが選択されていません。'), true);
      return;
    }

    const requestId = `compose_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    activeRequestId = requestId;
    setTranslatingUiState(true);

    try {
      const response = await extApi.runtime.sendMessage({
        action: 'COMPOSE_TRANSLATE_TEXT',
        requestId,
        text: savedText,
        targetLanguage,
        pin: pinValue || undefined
      });

      // すでに中断・クローズされていた場合は何もしない
      if (!isPopupOpen || activeRequestId !== requestId) {
        return;
      }

      if (response && response.aborted) {
        closePopup({ abortActive: false, restoreFocus: true });
        return;
      }

      if (response && response.needPin) {
        activeRequestId = null;
        setTranslatingUiState(false);
        if (isPinModalOpen && uiRefs) {
          uiRefs.pinError.textContent = response.message || getMsg('pinModalInvalid', 'PIN が正しくありません。');
          uiRefs.pinError.style.display = 'block';
          uiRefs.pinInput.select();
        } else {
          showPinView(response.message);
        }
        return;
      }

      if (isPinModalOpen) {
        hidePinView();
      }

      if (response && response.success && typeof response.translatedText === 'string') {
        const translated = response.translatedText;
        closePopup({ abortActive: false, restoreFocus: true });
        const inserted = insertTranslatedTextBelowSelection(translated);
        if (!inserted) {
          showToast(getMsg('composeErrInsertFailed', '翻訳結果の挿入に失敗しました。'), true);
        }
        savedRange = null;
        savedText = '';
        return;
      }

      // エラー時はポップアップを閉じずにトースト通知を出し、再試行可能な状態に戻す
      activeRequestId = null;
      setTranslatingUiState(false);
      const errMsg = (response && response.error)
        ? response.error
        : getMsg('errApiGeneric', '翻訳中にエラーが発生しました。');
      showToast(errMsg, true);
    } catch (err) {
      if (!isPopupOpen || activeRequestId !== requestId) {
        return;
      }
      activeRequestId = null;
      setTranslatingUiState(false);
      showToast((err && err.message) ? err.message : String(err), true);
    }
  }

  /* ----------------------------------------------------
   * ポップアップ構築 (<html> 直下 + Closed Shadow DOM)
   * ---------------------------------------------------- */
  async function openComposeTranslatePopup() {
    if (isPopupOpen) {
      focusPopupPrimaryControl();
      return;
    }

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      return;
    }

    const rawText = sel.toString();
    if (!rawText || rawText.trim().length === 0) {
      return;
    }

    savedText = rawText;
    savedRange = sel.getRangeAt(0).cloneRange();

    const languages = await loadComposeTargetLanguages();
    if (!document.documentElement) return;

    const host = document.createElement('div');
    host.setAttribute('data-tt-compose-ui', '1');
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
      }
      * {
        box-sizing: border-box;
      }
      .tt-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483646;
        background: rgba(15, 23, 42, 0.35);
        display: flex;
        align-items: center;
        justify-content: center;
        font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      }
      .tt-dialog {
        width: 340px;
        max-width: calc(100vw - 32px);
        background: #ffffff;
        color: #1e293b;
        border: 1px solid #cbd5e1;
        border-radius: 10px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.24);
        padding: 16px 18px;
      }
      .tt-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 12px;
      }
      .tt-title {
        font-size: 14px;
        font-weight: 700;
        margin: 0;
        color: #0f172a;
      }
      .tt-field {
        margin-bottom: 12px;
      }
      .tt-label {
        display: block;
        font-size: 12px;
        font-weight: 600;
        margin-bottom: 6px;
        color: #475569;
      }
      .tt-select,
      .tt-pin-input {
        width: 100%;
        padding: 8px 10px;
        font-size: 13px;
        border: 1px solid #94a3b8;
        border-radius: 6px;
        background: #ffffff;
        color: #0f172a;
        outline: none;
      }
      .tt-select:focus,
      .tt-pin-input:focus {
        border-color: #2563eb;
        box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.22);
      }
      .tt-select:disabled {
        opacity: 0.65;
        cursor: not-allowed;
      }
      .tt-status {
        display: none;
        align-items: center;
        gap: 8px;
        margin-bottom: 10px;
        font-size: 12px;
        color: #2563eb;
      }
      .tt-spinner {
        width: 14px;
        height: 14px;
        border: 2px solid #cbd5e1;
        border-top-color: #2563eb;
        border-radius: 50%;
        animation: tt-spin 0.8s linear infinite;
        flex-shrink: 0;
      }
      @keyframes tt-spin {
        to { transform: rotate(360deg); }
      }
      .tt-hint {
        font-size: 11px;
        color: #64748b;
        margin-bottom: 14px;
      }
      .tt-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
      }
      .tt-btn {
        padding: 7px 14px;
        font-size: 13px;
        font-weight: 600;
        border-radius: 6px;
        border: 1px solid transparent;
        cursor: pointer;
        transition: background-color 0.15s ease;
      }
      .tt-btn-primary {
        background: #2563eb;
        color: #ffffff;
      }
      .tt-btn-primary:hover {
        background: #1d4ed8;
      }
      .tt-btn-primary.is-abort {
        background: #dc2626;
      }
      .tt-btn-primary.is-abort:hover {
        background: #b91c1c;
      }
      .tt-btn-secondary {
        background: #f1f5f9;
        color: #334155;
        border-color: #cbd5e1;
      }
      .tt-btn-secondary:hover {
        background: #e2e8f0;
      }
      .tt-pin-view {
        display: none;
      }
      .tt-pin-desc {
        font-size: 12px;
        color: #475569;
        margin: 0 0 10px 0;
        line-height: 1.45;
      }
      .tt-pin-error {
        display: none;
        font-size: 12px;
        color: #dc2626;
        margin: 6px 0 0 0;
      }
      @media (prefers-color-scheme: dark) {
        .tt-backdrop {
          background: rgba(0, 0, 0, 0.52);
        }
        .tt-dialog {
          background: #1e293b;
          color: #f1f5f9;
          border-color: #475569;
        }
        .tt-title {
          color: #f8fafc;
        }
        .tt-label,
        .tt-pin-desc {
          color: #cbd5e1;
        }
        .tt-select,
        .tt-pin-input {
          background: #0f172a;
          color: #f8fafc;
          border-color: #475569;
        }
        .tt-status {
          color: #60a5fa;
        }
        .tt-spinner {
          border-color: #475569;
          border-top-color: #60a5fa;
        }
        .tt-hint {
          color: #94a3b8;
        }
        .tt-btn-secondary {
          background: #334155;
          color: #e2e8f0;
          border-color: #475569;
        }
        .tt-btn-secondary:hover {
          background: #475569;
        }
        .tt-pin-error {
          color: #f87171;
        }
      }
    `;
    shadow.appendChild(style);

    const backdrop = document.createElement('div');
    backdrop.className = 'tt-backdrop';
    backdrop.addEventListener('mousedown', (e) => {
      // 背景クリックで本文へフォーカスが移るのを防ぐ
      if (e.target === backdrop) {
        e.preventDefault();
        focusPopupPrimaryControl();
      }
    });

    const dialog = document.createElement('div');
    dialog.className = 'tt-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.addEventListener('keydown', (e) => {
      // 本文側へキーイベントを漏らさない
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        closePopup({ abortActive: true, restoreFocus: true });
        return;
      }
      if (!isPinModalOpen && e.key === 'Enter') {
        e.preventDefault();
        if (!isTranslating) {
          triggerComposeTranslation();
        }
      }
    });

    // --- メイン言語選択ビュー ---
    const mainView = document.createElement('div');

    const header = document.createElement('div');
    header.className = 'tt-header';
    const title = document.createElement('h3');
    title.className = 'tt-title';
    title.textContent = getMsg('composePopupTitle', '選択テキストを翻訳');
    header.appendChild(title);
    mainView.appendChild(header);

    const field = document.createElement('div');
    field.className = 'tt-field';
    const label = document.createElement('label');
    label.className = 'tt-label';
    label.textContent = getMsg('composeTargetLangLabel', '翻訳先の言語:');
    const selectEl = document.createElement('select');
    selectEl.className = 'tt-select';
    languages.forEach((langName) => {
      const opt = document.createElement('option');
      opt.value = langName;
      opt.textContent = langName;
      selectEl.appendChild(opt);
    });
    field.appendChild(label);
    field.appendChild(selectEl);
    mainView.appendChild(field);

    const statusRow = document.createElement('div');
    statusRow.className = 'tt-status';
    const spinner = document.createElement('span');
    spinner.className = 'tt-spinner';
    const statusText = document.createElement('span');
    statusText.textContent = getMsg('composeTranslatingStatus', '翻訳中...');
    statusRow.appendChild(spinner);
    statusRow.appendChild(statusText);
    mainView.appendChild(statusRow);

    const hint = document.createElement('div');
    hint.className = 'tt-hint';
    hint.textContent = getMsg('composePopupHint', 'Enter で翻訳 / Esc で閉じる');
    mainView.appendChild(hint);

    const actions = document.createElement('div');
    actions.className = 'tt-actions';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tt-btn tt-btn-secondary';
    closeBtn.textContent = getMsg('composeBtnClose', '閉じる');
    closeBtn.addEventListener('click', () => {
      closePopup({ abortActive: true, restoreFocus: true });
    });

    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'tt-btn tt-btn-primary';
    actionBtn.textContent = getMsg('composeBtnTranslate', '翻訳');
    actionBtn.addEventListener('click', () => {
      if (isTranslating) {
        closePopup({ abortActive: true, restoreFocus: true });
      } else {
        triggerComposeTranslation();
      }
    });

    actions.appendChild(closeBtn);
    actions.appendChild(actionBtn);
    mainView.appendChild(actions);

    // --- PIN 入力ビュー ---
    const pinView = document.createElement('div');
    pinView.className = 'tt-pin-view';

    const pinHeader = document.createElement('div');
    pinHeader.className = 'tt-header';
    const pinTitle = document.createElement('h3');
    pinTitle.className = 'tt-title';
    pinTitle.textContent = getMsg('pinModalTitle', '暗号化解除 PIN の入力');
    pinHeader.appendChild(pinTitle);
    pinView.appendChild(pinHeader);

    const pinDesc = document.createElement('p');
    pinDesc.className = 'tt-pin-desc';
    pinView.appendChild(pinDesc);

    const pinField = document.createElement('div');
    pinField.className = 'tt-field';
    const pinInput = document.createElement('input');
    pinInput.type = 'password';
    pinInput.className = 'tt-pin-input';
    pinInput.autocomplete = 'off';
    pinInput.placeholder = getMsg('pinModalPlaceholder', 'PIN を入力');
    const pinError = document.createElement('p');
    pinError.className = 'tt-pin-error';
    pinField.appendChild(pinInput);
    pinField.appendChild(pinError);
    pinView.appendChild(pinField);

    const pinActions = document.createElement('div');
    pinActions.className = 'tt-actions';

    const pinCancelBtn = document.createElement('button');
    pinCancelBtn.type = 'button';
    pinCancelBtn.className = 'tt-btn tt-btn-secondary';
    pinCancelBtn.textContent = getMsg('pinModalCancel', 'キャンセル');
    pinCancelBtn.addEventListener('click', () => {
      closePopup({ abortActive: true, restoreFocus: true });
    });

    const pinSubmitBtn = document.createElement('button');
    pinSubmitBtn.type = 'button';
    pinSubmitBtn.className = 'tt-btn tt-btn-primary';
    pinSubmitBtn.textContent = getMsg('pinModalSubmit', '解除して翻訳');

    const submitPin = () => {
      const val = pinInput.value;
      if (!val) {
        pinError.textContent = getMsg('pinModalEmpty', 'PIN を入力してください。');
        pinError.style.display = 'block';
        pinInput.focus();
        return;
      }
      pinError.style.display = 'none';
      hidePinView();
      triggerComposeTranslation(val);
    };

    pinSubmitBtn.addEventListener('click', submitPin);
    pinInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        submitPin();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closePopup({ abortActive: true, restoreFocus: true });
      }
    });

    pinActions.appendChild(pinCancelBtn);
    pinActions.appendChild(pinSubmitBtn);
    pinView.appendChild(pinActions);

    dialog.appendChild(mainView);
    dialog.appendChild(pinView);
    backdrop.appendChild(dialog);
    shadow.appendChild(backdrop);

    document.documentElement.appendChild(host);
    popupHost = host;
    isPopupOpen = true;
    uiRefs = {
      mainView,
      selectEl,
      statusRow,
      actionBtn,
      closeBtn,
      pinView,
      pinDesc,
      pinInput,
      pinError
    };

    window.addEventListener('keydown', handleGlobalKeyDownWhileOpen, true);
    window.addEventListener('focusin', handleGlobalFocusInWhileOpen, true);

    setTimeout(() => {
      if (isPopupOpen && uiRefs && uiRefs.selectEl) {
        uiRefs.selectEl.focus();
      }
    }, 0);
  }

  /* ----------------------------------------------------
   * ショートカットキー監視 (受信翻訳と同じ Alt + key)
   * ---------------------------------------------------- */
  window.addEventListener('keydown', (e) => {
    if (isPopupOpen) return;
    if (!shortcutEnabled) return;
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (!e.key || e.key.toLowerCase() !== shortcutKey) return;

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      return;
    }
    const selectedText = sel.toString();
    if (!selectedText || selectedText.trim().length === 0) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    openComposeTranslatePopup();
  }, true);

  /* ----------------------------------------------------
   * バックグラウンドからのメッセージ受信
   * ---------------------------------------------------- */
  if (extApi.runtime && extApi.runtime.onMessage) {
    extApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!message || !message.action) return false;

      if (message.action === 'PING') {
        sendResponse({ pong: true, compose: true });
        return false;
      }

      if (message.action === 'COMPOSE_TRANSLATE_SELECTION_COMMAND') {
        const now = Date.now();
        if (now - lastCommandTimestamp < 500) {
          sendResponse({ status: 'started' });
          return false;
        }
        lastCommandTimestamp = now;
        openComposeTranslatePopup();
        sendResponse({ status: 'started' });
        return false;
      }

      if (message.action === 'CLEANUP_COMPOSE_UI') {
        cleanupAllComposeUi();
        sendResponse({ cleaned: true });
        return false;
      }

      return false;
    });
  }
})();
