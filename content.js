(function () {
  const LOG_PREFIX = "[ZAPIFLOW]";

  function log(...args) {
    console.log(LOG_PREFIX, ...args);
  }

  function warn(...args) {
    console.warn(LOG_PREFIX, ...args);
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function randomIntInclusive(min, max) {
    const a = Math.ceil(min);
    const b = Math.floor(max);
    return a + Math.floor(Math.random() * (b - a + 1));
  }

  // Corrida com timeout: rejeita se a promise não resolver em `ms` (evita
  // awaits sem limite que travavam a fila para sempre).
  function withTimeout(promise, ms, message) {
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message || `Operation timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
  }

  // Palavras-chave que indicam que o prompt precisa da imagem de referência.
  // (Espelhado no sidepanel.js — usado no modo imagem; no modo vídeo a imagem
  // é sempre anexada porque ela É o assunto do vídeo.)
  const PROMPT_CHARACTER_RE = /\b(woman|man|person|gardener|character|characters|mulher|homem|personagem|personagens)\b/i;
  function promptMentionsCharacter(text) {
    return PROMPT_CHARACTER_RE.test(String(text || ""));
  }

  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return (
      r.width > 0 &&
      r.height > 0 &&
      style.visibility !== "hidden" &&
      style.display !== "none"
    );
  }

  /** Plain text roughly visible in a Slate contenteditable (drops ZWSP / FEFF). */
  function editorPlainText(el) {
    return (el.innerText || "")
      .replace(/[\u200b\ufeff]/g, "")
      .replace(/\n+/g, " ")
      .trim();
  }

  function base64ToFile(dataUrl, filename = "reference.png") {
    const arr = dataUrl.split(",");
    const mime = arr[0].match(/:(.*?);/)[1];
    const bstr = atob(arr[1]);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) {
      u8arr[n] = bstr.charCodeAt(n);
    }
    return new File([u8arr], filename, { type: mime });
  }

  async function pasteImageIntoEditor(el, file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    const ev = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      composed: true,
      clipboardData: dt
    });
    if (!ev.clipboardData) {
      try {
        Object.defineProperty(ev, "clipboardData", {
          value: dt,
          enumerable: true,
          configurable: true,
        });
      } catch {
        /* ignore */
      }
    }
    el.dispatchEvent(ev);
  }

  function editorSeemsToContain(el, text) {
    const t = text.trim();
    if (!t) return false;
    const raw = editorPlainText(el);
    if (raw.includes(t)) return true;
    const head = t.slice(0, Math.min(48, t.length));
    return raw.includes(head);
  }

  /**
   * Sinal FORTE de que a imagem de referência realmente está dentro do editor:
   * um <img> real, um data:/blob: do arquivo, a tag <img> no HTML, um
   * background-image inline, ou o nome do arquivo aparecendo no HTML (a pill
   * costuma exibir o nome). Evita aceitar re-renderizações genéricas do Slate
   * (placeholder/foco) como se fossem a imagem anexada.
   */
  function referenceAttachPresent(el, searchName) {
    if (!el) return false;
    if (el.querySelector("img")) return true;
    const html = el.innerHTML || "";
    if (
      html.includes("data:image") ||
      html.includes("blob:") ||
      /<img\b/i.test(html) ||
      /background-image\s*:\s*url/i.test(html)
    ) {
      return true;
    }
    const name = String(searchName || "").trim().toLowerCase();
    if (name && html.toLowerCase().includes(name)) return true;
    return false;
  }

  /**
   * Prefer the editable with Flow's main placeholder; else the lowest visible Slate box (prompt bar).
   */
  function findFlowPromptEditor() {
    const candidates = [];
    for (const el of document.querySelectorAll(
      '[data-slate-editor="true"][contenteditable="true"]'
    )) {
      if (!isVisible(el)) continue;
      candidates.push(el);
    }
    if (!candidates.length) return null;

    const withPlaceholder = candidates.filter((el) => {
      const ph = el.querySelector("[data-slate-placeholder]");
      if (!ph) return false;
      const label = (ph.textContent || "").toLowerCase();
      return (
        label.includes("what do you want") ||
        label.includes("create") ||
        label.includes("generate")
      );
    });
    const pool = withPlaceholder.length ? withPlaceholder : candidates;
    return pool.sort(
      (a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom
    )[0];
  }

  function firstMatch(selectors) {
    for (const sel of selectors || []) {
      try {
        const el = document.querySelector(sel);
        if (el) return el;
      } catch {
        /* invalid selector */
      }
    }
    return null;
  }

  /**
   * Focus like a user: scroll, then click inside the box so React/Slate activates the field.
   */
  async function focusEditorLikeUser(el) {
    el.scrollIntoView({ block: "center", inline: "nearest" });
    await sleep(40);
    const r = el.getBoundingClientRect();
    const cx = Math.min(Math.max(r.left + r.width / 2, r.left + 8), r.right - 8);
    const cy = Math.min(Math.max(r.top + r.height / 2, r.top + 8), r.bottom - 8);
    const common = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: 0,
      buttons: 1,
    };
    el.dispatchEvent(new PointerEvent("pointerdown", { ...common, pointerId: 1, pointerType: "mouse" }));
    el.dispatchEvent(new MouseEvent("mousedown", common));
    el.dispatchEvent(new PointerEvent("pointerup", { ...common, pointerId: 1, pointerType: "mouse" }));
    el.dispatchEvent(new MouseEvent("mouseup", common));
    el.dispatchEvent(new MouseEvent("click", common));
    el.focus();
    await sleep(50);
  }

  async function selectAllInEditor(el) {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    await sleep(30);
  }

  async function clearEditorContent(el) {
    await selectAllInEditor(el);
    try {
      document.execCommand("delete", false, null);
    } catch {
      el.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "deleteContentBackward",
        })
      );
    }
    await sleep(40);
  }

  function dispatchSyntheticPaste(el, text) {
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    const ev = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    try {
      Object.defineProperty(ev, "clipboardData", {
        value: dt,
        enumerable: true,
        configurable: true,
      });
    } catch {
      /* ignore */
    }
    return el.dispatchEvent(ev);
  }

  async function typeInsertTextEvents(el, text, charDelayMs) {
    el.focus();
    const endSel = window.getSelection();
    const endRange = document.createRange();
    endRange.selectNodeContents(el);
    endRange.collapse(false);
    endSel.removeAllRanges();
    endSel.addRange(endRange);
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      el.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType: "insertText",
          data: char,
        })
      );
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          composed: true,
          inputType: "insertText",
          data: char,
        })
      );
      if (charDelayMs > 0) await sleep(charDelayMs);
    }
  }

  /**
   * Slate/React ignores raw DOM writes — drive the same path as typing/pasting.
   */
  async function clickPlusButton() {
    const selectors = globalThis.FLOW_BATCH_DEFAULT_SELECTORS.uploadButton || [];
    let btn = firstMatch(selectors.filter(s => !s.includes(':contains')));
    
    if (!btn || !isVisible(btn)) {
      btn = Array.from(document.querySelectorAll('button')).find(b => {
         return isVisible(b) && (b.textContent || '').includes('add_2');
      });
    }

    if (!btn || !isVisible(btn)) {
      for (const b of document.querySelectorAll('button')) {
        if (!isVisible(b)) continue;
        const text = b.textContent.trim().toLowerCase();
        if (text === 'add' || text === 'add_circle' || text === 'add_photo_alternate') {
          btn = b;
          break;
        }
      }
    }
    if (btn) {
      log("Found '+' button, clicking it.");
      btn.click();
      return true;
    }
    return false;
  }

  async function clickExistingReference(searchTerm) {
    const term = String(searchTerm || "reference").trim().toLowerCase();
    const matches = Array.from(document.querySelectorAll('div, span, p')).filter(el => {
      if (!isVisible(el)) return false;
      const txt = (el.textContent || "").trim().toLowerCase();
      return txt.length > 0 && txt.includes(term);
    });

    if (matches.length > 0) {
      // Prefere o elemento MAIS específico (menor texto) — o item do asset em
      // vez de um container/página inteira que apenas contém o termo.
      const target = matches.sort((a, b) => a.textContent.length - b.textContent.length)[0];
      const clickable = target.closest('button, [role="menuitem"], li, [role="button"]') || target;
      clickable.click();
      return true;
    }
    return false;
  }

  async function injectTextIntoFlowPrompt(el, text, charDelayMs, refImageFile = null, isFirstPrompt = false, refImageName = null) {
    if (!text && !refImageFile) return false;

    await focusEditorLikeUser(el);
    await clearEditorContent(el);
    await focusEditorLikeUser(el);

    if (refImageFile) {
      let attachedFromMenu = false;

      log("Attempting to attach from existing assets...");
      if (await clickPlusButton()) {
        let found = false;
        for (let i = 0; i < 10; i++) {
          await sleep(500);
          if (await clickExistingReference(refImageName)) {
            found = true;
            break;
          }
        }

        if (found) {
          // Confirmação real: a pill/imagem de referência precisa APARECER
          // dentro do editor (sinal forte), não basta uma mudança genérica de DOM.
          let confirmed = false;
          for (let k = 0; k < 10; k++) {
            await sleep(300);
            if (referenceAttachPresent(el, refImageName)) {
              confirmed = true;
              break;
            }
          }
          if (confirmed) {
            log("Reference image confirmed in prompt editor (menu attach).");
            attachedFromMenu = true;
            await sleep(1500); // Deixa a pill/miniatura renderizar antes de digitar
          } else {
            log("Menu attach not confirmed in editor. Falling back to paste...");
            await focusEditorLikeUser(el); // clicks editor to close menu
            await sleep(500);
          }
        } else {
          log("Not found in menu. Closing menu and falling back to paste...");
          await focusEditorLikeUser(el); // clicks editor to close menu
          await sleep(500);
        }
      }

      if (!attachedFromMenu) {
        const selectors = globalThis.FLOW_BATCH_DEFAULT_SELECTORS;

        await pasteImageIntoEditor(el, refImageFile);
        log("Waiting for reference image to appear in editor...");

        // 1) Espera a imagem REALMENTE aparecer no editor — sinal FORTE: a pill/
        //    miniatura com <img>/data:/blob:/nome do arquivo. Não aceita apenas
        //    mudança de innerHTML nem aumento genérico de <img> na página (o
        //    Flow carrega miniaturas de mídias em segundo plano e re-renderiza o
        //    editor por motivos que não são o anexo da referência).
        let changed = false;
        for (let i = 0; i < 120 && !changed; i++) { // até 60s
          if (referenceAttachPresent(el, refImageName)) {
            changed = true;
            break;
          }
          await sleep(500);
        }

        if (changed) {
          log("Reference image detected in editor, waiting for upload to settle...");
          // 2) Só considera "pronto" quando: sem progressbar visível, submit
          //    habilitado (se encontrável) E o DOM do editor ficou ESTÁVEL por
          //    ~3s consecutivas. Removido o atalho de "8s sem spinner = pronto":
          //    preferimos esperar de verdade a enviar o prompt antes do upload
          //    terminar de processar.
          let stableFor = 0;
          let lastHtml = el.innerHTML;
          let lastImgs = document.querySelectorAll('img').length;
          let settled = false;
          for (let i = 0; i < 120; i++) { // até 60s
            let visibleSpinner = false;
            for (const s of document.querySelectorAll('[role="progressbar"]')) {
              if (isVisible(s)) visibleSpinner = true;
            }
            const submitBtn = firstMatch(selectors.submitButton || []) || findCreateButtonByArrowIcon();
            const isSubmitDisabled = submitBtn && (submitBtn.disabled || submitBtn.getAttribute('aria-disabled') === 'true');

            const htmlNow = el.innerHTML;
            const imgsNow = document.querySelectorAll('img').length;
            const sameDom = htmlNow === lastHtml && imgsNow === lastImgs;
            lastHtml = htmlNow;
            lastImgs = imgsNow;

            if (!visibleSpinner && !isSubmitDisabled && sameDom && referenceAttachPresent(el, refImageName)) {
              stableFor++;
            } else {
              stableFor = 0;
            }

            if (stableFor >= 6) { // ~3s estável
              settled = true;
              log("Upload settled (editor estável ~3s, sem progresso, submit habilitado).");
              break;
            }
            await sleep(500);
          }
          if (!settled) {
            // Não assentou em 60s. Se ainda há progresso visível, o upload está
            // travado — aborta em vez de enviar o prompt com a imagem pela metade.
            let stillBusy = false;
            for (const s of document.querySelectorAll('[role="progressbar"]')) {
              if (isVisible(s)) stillBusy = true;
            }
            if (stillBusy) {
              log("Upload ainda em progresso após 60s — abortando este prompt.");
              return "reference_attach_failed";
            }
            warn("Upload não assentou em 60s — seguindo com buffer final de segurança.");
          }
          await sleep(2500); // Final safety buffer
        } else {
          log("Warning: Reference image NOT detected in editor after 60s.");
          // Usuário esperava a imagem de referência anexada — em vez de seguir
          // enviando o prompt sem ela, aborta este prompt com erro claro
          // (propagado até o painel marcar como falha).
          return "reference_attach_failed";
        }
      } // End if (!attachedFromMenu)
      
      await focusEditorLikeUser(el);
    }

    if (!text) return true;

    // 1. Try synthetic paste
    dispatchSyntheticPaste(el, text);
    await sleep(200);
    if (editorSeemsToContain(el, text)) {
      log("Filled prompt via synthetic paste.");
      return true;
    }

    // 2. Try beforeinput
    log("Text not found, trying beforeinput...");
    const before = new InputEvent("beforeinput", {
      bubbles: true, cancelable: true, composed: true,
      inputType: "insertText", data: text,
    });
    el.dispatchEvent(before);
    el.dispatchEvent(new InputEvent("input", {
      bubbles: true, composed: true,
      inputType: "insertText", data: text,
    }));
    await sleep(200);
    if (editorSeemsToContain(el, text)) {
      log("Filled prompt via insertText beforeinput.");
      return true;
    }

    // 3. Try execCommand insertText
    log("Trying execCommand insertText per character...");
    for (let j = 0; j < text.length; j++) {
      try { document.execCommand("insertText", false, text[j]); } catch {}
      if (charDelayMs > 0) await sleep(charDelayMs);
    }
    await sleep(200);
    if (editorSeemsToContain(el, text)) {
      log("Filled prompt via execCommand insertText.");
      return true;
    }

    // 4. Try InputEvents
    log("Trying per-character InputEvent insertText...");
    await typeInsertTextEvents(el, text, charDelayMs);
    await sleep(200);
    if (editorSeemsToContain(el, text)) {
      log("Filled prompt via synthetic InputEvents.");
      return true;
    }

    log("Prompt verification failed; editor text:", editorPlainText(el).slice(0, 120));
    return false;
  }

  function findCreateButtonByArrowIcon() {
    const candidates = [];
    for (const btn of document.querySelectorAll("button")) {
      if (!isVisible(btn)) continue;
      const icon = btn.querySelector("i.google-symbols");
      if (icon && icon.textContent?.trim() === "arrow_forward") {
        candidates.push(btn);
      }
    }
    if (!candidates.length) return null;
    return candidates.sort(
      (a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom
    )[0];
  }

  /**
   * Find the Create button by its visually-hidden <span> label.
   * Google Flow wraps "Create" in a clip-rect hidden span inside the button.
   */
  function findCreateButtonByHiddenLabel() {
    for (const btn of document.querySelectorAll("button")) {
      if (!isVisible(btn)) continue;
      const spans = btn.querySelectorAll("span");
      for (const span of spans) {
        if (span.textContent?.trim().toLowerCase() === "create") {
          return btn;
        }
      }
    }
    return null;
  }

  /**
   * Consolidated submit button discovery with diagnostic logging.
   */
  function findSubmitButton(selectors) {
    let btn = firstMatch(selectors.submitButton || []);
    if (btn && isVisible(btn)) {
      log("Submit button found via CSS selector.");
      return btn;
    }

    btn = findCreateButtonByArrowIcon();
    if (btn) {
      log("Submit button found via arrow_forward icon.");
      return btn;
    }

    btn = findCreateButtonByHiddenLabel();
    if (btn) {
      log("Submit button found via hidden 'Create' label.");
      return btn;
    }

    for (const b of document.querySelectorAll("button")) {
      if (!isVisible(b)) continue;
      if (b.textContent?.toLowerCase().includes("create")) {
        log("Submit button found via textContent scan.");
        return b;
      }
    }

    warn("Submit button NOT found by any strategy.");
    return null;
  }

  /* ── MAIN world React fiber click ──────────────────────────────────
   * Marks the target element, then asks the background service worker
   * to inject a function via chrome.scripting.executeScript in the
   * MAIN world. This bypasses both CSP and isTrusted checks — the
   * injected code calls React's onClick handler directly.
   * ---------------------------------------------------------------- */

  const FQ_MARKER_ATTR = "data-fq-click-target";
  let fqClickCounter = 0;

  async function clickViaReactFiber(el) {
    const token = String(++fqClickCounter);
    el.setAttribute(FQ_MARKER_ATTR, token);
    try {
      const result = await withTimeout(
        chrome.runtime.sendMessage({
          type: "REACT_FIBER_CLICK",
          token,
          markerAttr: FQ_MARKER_ATTR,
        }),
        10000,
        "REACT_FIBER_CLICK: timeout após 10s (sem resposta do background)"
      );
      return result || { ok: false, reason: "no response from background" };
    } catch (e) {
      warn("clickViaReactFiber falhou:", String(e?.message || e));
      return { ok: false, reason: String(e?.message || e) };
    } finally {
      el.removeAttribute(FQ_MARKER_ATTR);
    }
  }

  /**
   * Click a button with full pointer/mouse event sequence (synthetic fallback).
   */
  function clickButtonSynthetic(btn) {
    const r = btn.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const common = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: 0,
      buttons: 1,
    };
    btn.dispatchEvent(new PointerEvent("pointerdown", { ...common, pointerId: 1, pointerType: "mouse" }));
    btn.dispatchEvent(new MouseEvent("mousedown", common));
    btn.dispatchEvent(new PointerEvent("pointerup", { ...common, pointerId: 1, pointerType: "mouse" }));
    btn.dispatchEvent(new MouseEvent("mouseup", common));
    btn.dispatchEvent(new MouseEvent("click", { ...common, buttons: 0 }));
    btn.click();
  }

  /**
   * Try all click strategies: React fiber onSubmit → onClick → synthetic events
   */
  async function clickSubmitButton(btn) {
    // Attempt 1: React fiber direct call (bypasses isTrusted entirely)
    const fiberResult = await clickViaReactFiber(btn);
    if (fiberResult.ok) {
      log(`Submit via React fiber: ${fiberResult.method} at depth ${fiberResult.depth}`);
      return true;
    }
    warn("React fiber submit failed:", JSON.stringify(fiberResult));

    // Attempt 2: Full synthetic pointer/mouse event sequence
    warn("Trying synthetic click events (may not work with isTrusted checks)...");
    clickButtonSynthetic(btn);
    return true;
  }

  function submitViaEnter(el) {
    for (const type of ["keydown", "keypress", "keyup"]) {
      el.dispatchEvent(
        new KeyboardEvent(type, {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        })
      );
    }
  }

  async function dismissOptionalOverlays(selectorsConfig) {
    const list = selectorsConfig.dismissOverlays || [];
    for (let i = 0; i < 3; i++) {
      const btn = firstMatch(list);
      if (btn && isVisible(btn)) {
        btn.click();
        await sleep(400);
      } else break;
    }
  }

  // ── Keep-alive ────────────────────────────────────────────────────
  // O Chrome "congela" os timers de uma aba em segundo plano (e descarta abas
  // ociosas). Um oscilador de áudio INAUDÍVEL marca a aba como "tocando som",
  // o que impede o congelamento agressivo — assim a fila continua mesmo se você
  // trocar de aba ou minimizar. Não restaura o rAF de aba oculta, mas mantém os
  // timers + o MutationObserver vivos pra capturar e baixar as mídias.
  let keepAlive = null;
  function setKeepAlive(on) {
    try {
      if (on) {
        // Instala o anti-pausa (MAIN world) pra a página não se pausar ao
        // minimizar/trocar de aba. Idempotente do outro lado.
        chrome.runtime.sendMessage({ type: "INSTALL_AWAKE_SHIM" }).catch(() => {});
        if (keepAlive) { keepAlive.ctx.resume?.(); return; }
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        const ctx = new Ctx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        gain.gain.value = 0.0001;   // praticamente silêncio
        osc.frequency.value = 30;   // sub-grave inaudível
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        keepAlive = { ctx, osc };
        if (ctx.state === "suspended") ctx.resume().catch(() => {});
      } else if (keepAlive) {
        try { keepAlive.osc.stop(); } catch {}
        try { keepAlive.ctx.close(); } catch {}
        keepAlive = null;
      }
    } catch {
      /* ignore */
    }
  }

  let runToken = 0;

  async function runQueue(payload) {
    const token = ++runToken;
    let prompts = (payload.prompts || []).map((p) => String(p).trim()).filter(Boolean);
    const waitMinMs = Math.max(0, payload.waitMinMs ?? 10_000);
    const waitMaxMs = Math.max(waitMinMs, payload.waitMaxMs ?? 30_000);
    const preferEnter = payload.preferEnter === true;
    const charDelayMs = Math.max(0, payload.charDelayMs ?? 50);
    const refImageBase64 = payload.refImage;
    // No modo vídeo o painel manda a URL da imagem gerada; buscamos aqui
    // (contexto logado do labs.google) e colamos como frame de referência.
    const refImageUrl = payload.refImageUrl;
    const refImageName = payload.refImageName;
    const videoMode = payload.videoMode === true;
    let refImageFile = null;
    if (refImageBase64) {
      // Nomeia o arquivo com o nome escolhido pelo usuário para o menu de
      // assets do Flow exibir o mesmo texto usado como termo de busca.
      refImageFile = base64ToFile(refImageBase64, refImageName || "reference.png");
      log(`Converted reference image (size: ${refImageFile.size} bytes)`);
    } else if (refImageUrl) {
      try {
        refImageFile = await fetchImageAsFile(refImageUrl);
        log(`Fetched reference image from URL (size: ${refImageFile.size} bytes)`);
      } catch (e) {
        return { error: "Não consegui baixar a imagem para gerar o vídeo: " + String(e?.message || e),
                 completed: 0, failedPromptIndex: 0 };
      }
    } else {
      log("Sem imagem de referência no payload — o prompt será enviado sem anexo.");
    }

    /** Only bundled defaults — never merge message-supplied selectors (reduces attack surface). */
    const selectors = globalThis.FLOW_BATCH_DEFAULT_SELECTORS;

    for (let i = 0; i < prompts.length; i++) {
      if (token !== runToken) {
        log("Stopped by user.");
        return { stopped: true, completed: i };
      }

      const text = prompts[i];

      await dismissOptionalOverlays(selectors);

      let input = findFlowPromptEditor();
      if (!input) {
        input = firstMatch(selectors.promptInput || []);
      }
      if (!input || !isVisible(input)) {
        const msg =
          "Could not find prompt field. Open a Flow project tab (…/flow/project/…) and try again.";
        log(msg);
        return { error: msg, completed: i, failedPromptIndex: i };
      }

      // No modo vídeo cada imagem é nova → sempre colamos direto (não tentamos
      // reaproveitar do menu de assets).
      const isFirstPrompt = videoMode ? true : (i === 0);
      // Ordem obrigatória: (1) anexar a referência PRIMEIRO e aguardar o upload
      // ser confirmado no DOM, (2) SÓ DEPOIS inserir e enviar o prompt. A imagem
      // só é anexada quando o prompt menciona personagem (modo imagem); no modo
      // vídeo ela é sempre anexada.
      const useRefForPrompt = videoMode || promptMentionsCharacter(text);
      if (refImageFile && !useRefForPrompt) {
        log(`Prompt ${i + 1} não menciona personagem — enviando sem imagem de referência.`);
      }
      const ok = await injectTextIntoFlowPrompt(input, text, charDelayMs, useRefForPrompt ? refImageFile : null, isFirstPrompt, refImageName);
      if (ok === "reference_attach_failed") {
        return {
          error:
            "Falha ao anexar a imagem de referência — o Flow não aceitou a imagem nem pelo menu de assets nem por colagem. O prompt NÃO foi enviado para não gerar sem o personagem. Anexe a imagem manualmente uma vez e tente de novo.",
          completed: i,
          failedPromptIndex: i,
          referenceAttachFailed: true,
        };
      }
      if (!ok) {
        return {
          error:
            "Could not set prompt text in a way Flow accepts. Try entering one prompt manually once, then retry the queue.",
          completed: i,
          failedPromptIndex: i,
        };
      }

      await sleep(200);

      let submitted = false;
      if (!preferEnter) {
        const submit = findSubmitButton(selectors);
        if (submit) {
          try {
            await clickSubmitButton(submit);
            submitted = true;
            log(`Submitted prompt ${i + 1}/${prompts.length}.`);
          } catch (e) {
            warn(`Click failed for prompt ${i + 1}:`, e?.message || e);
          }
        } else {
          warn(`No submit button found for prompt ${i + 1}, will try Enter.`);
        }
      }
      if (!submitted) {
        submitViaEnter(input);
        log(`Sent Enter to submit (prompt ${i + 1}/${prompts.length})`);
      }

      if (i < prompts.length - 1) {
        const pause = randomIntInclusive(waitMinMs, waitMaxMs);
        log(`Waiting ${Math.round(pause / 1000)}s before next prompt…`);
        await sleep(pause);
      }
    }

    return { done: true, completed: prompts.length };
  }

  // Count failure cards by the "Retry" span inside a button.
  // O texto é localizado pelo Flow (PT/ES/FR/DE...), então cobrimos as variações.
  const RETRY_LABELS = /^(retry|tentar novamente|reintentar|réessayer|wiederholen|riprova)$/i;
  function countFailCards() {
    var n = 0;
    document.querySelectorAll("button span").forEach(function(span) {
      if (span.children.length === 0 && RETRY_LABELS.test(span.textContent.trim())) n++;
    });
    return n;
  }

  // Imagens geradas pelo Flow. O atributo alt é LOCALIZADO ("Generated image" em
  // inglês, "Imagem gerada" em PT, "Imagen generada" em ES...), por isso casamos
  // as variações conhecidas E, como rede de segurança independente de idioma,
  // qualquer <img> servida pelo próprio Flow (host labs.google) com tamanho de
  // imagem real — o avatar do usuário vem de googleusercontent e fica de fora.
  function isLabsMediaSrc(src) {
    if (!src || !/^https?:/.test(src)) return false;
    try { return new URL(src).host.includes("labs.google"); } catch { return false; }
  }

  // alt localizado da MINIATURA do vídeo ("Miniatura do vídeo" PT, "Video
  // thumbnail" EN, etc.) — é o <img> visível que representa um vídeo pronto.
  const VIDEO_THUMB_ALT = /miniatura do v[ií]deo|video thumbnail|miniatura del v[ií]deo|miniature de la vid[eé]o|videovorschau|miniatura( del)? video/i;

  const GENERATED_ALT = /generated image|imagem gerada|imagen generada|image g[eé]n[eé]r[eé]e|generiertes bild|immagine generata/i;
  function getGeneratedImgs() {
    return Array.from(document.querySelectorAll("img")).filter(function (img) {
      const alt = img.getAttribute("alt") || "";
      // Nunca tratar a miniatura de um VÍDEO como imagem gerada.
      if (VIDEO_THUMB_ALT.test(alt)) return false;
      if (GENERATED_ALT.test(alt)) return true;
      const src = img.src || "";
      if (!isLabsMediaSrc(src)) return false;
      const r = img.getBoundingClientRect();
      return r.width >= 200 && r.height >= 150;
    });
  }

  // Vídeos gerados pelo Flow. O vídeo pronto vira um <video src="...media
  // .getMediaUrlRedirect?name=UUID"> — MAS o Flow o deixa OCULTO (0×0) até o
  // mouse passar por cima. Por isso NÃO filtramos por tamanho: detectamos o
  // <video> mesmo invisível, e também o <img alt="Miniatura do vídeo"> (que
  // fica visível) como rede de segurança. Os dois apontam pro mesmo asset
  // (?name=…); a deduplicação por name acontece na espera.
  function getGeneratedVideos() {
    const out = [];
    for (const v of document.querySelectorAll("video")) {
      if (isLabsMediaSrc(v.src || v.currentSrc || "")) out.push(v);
    }
    for (const img of document.querySelectorAll("img")) {
      if (VIDEO_THUMB_ALT.test(img.getAttribute("alt") || "") && isLabsMediaSrc(img.src || "")) {
        out.push(img);
      }
    }
    return out;
  }

  // Devolve a lista de mídias (img OU video) conforme o tipo pedido.
  function getGeneratedMedia(kind) {
    return kind === "video" ? getGeneratedVideos() : getGeneratedImgs();
  }

  // Busca uma imagem por URL (no contexto logado do labs.google) e devolve um
  // File pronto pra colar no editor — usado pra reinserir a imagem no modo vídeo.
  async function fetchImageAsFile(url, filename = "reference.png") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const resp = await fetch(url, { signal: controller.signal });
      const blob = await resp.blob();
      const ext = (blob.type.split("/")[1] || "png").replace("jpeg", "jpg");
      const name = filename.replace(/\.[^.]+$/, "") + "." + ext;
      return new File([blob], name, { type: blob.type || "image/png" });
    } catch (e) {
      if (controller.signal.aborted) {
        throw new Error("Timeout (10s) buscando a imagem de referência por URL.");
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /* ── Motor via API (v1.4) ─────────────────────────────────────────
   * Em vez de raspar o DOM — que o Flow VIRTUALIZA (desmonta tiles fora da
   * tela) e PAUSA em aba oculta — perguntamos ao próprio backend do Flow a
   * lista de mídias do projeto: GET /fx/api/trpc/flow.projectInitialData
   * (same-origin, autenticado pelo cookie da sessão). Cada mídia traz o
   * name (uuid), o tipo e o PROMPT EXATO que a gerou; o download é
   * name → /fx/api/trpc/media.getMediaUrlRedirect?name=…
   * Não depende de nada renderizado: funciona minimizado, em outra aba,
   * com qualquer zoom e sem rolar a tela.
   * ---------------------------------------------------------------- */

  const MEDIA_REDIRECT_URL =
    "https://labs.google/fx/api/trpc/media.getMediaUrlRedirect?name=";

  function getProjectIdFromUrl() {
    const m = location.pathname.match(/\/project\/([0-9a-f-]{36})/i);
    return m ? m[1] : null;
  }

  async function fetchProjectMediaList() {
    const projectId = getProjectIdFromUrl();
    if (!projectId) throw new Error("URL sem /project/<id> — abra um projeto do Flow");
    const input = encodeURIComponent(JSON.stringify({ json: { projectId } }));
    const resp = await fetch("/fx/api/trpc/flow.projectInitialData?input=" + input, {
      credentials: "same-origin",
    });
    if (!resp.ok) throw new Error("projectInitialData HTTP " + resp.status);
    const data = await resp.json();
    const pc = data?.result?.data?.json?.projectContents || {};
    const media = Array.isArray(pc.media) ? pc.media : [];
    return media.map((m) => {
      const req = m.mediaMetadata?.requestData || {};
      // A mídia de imagem vem com o bloco `image`; vídeo é o resto (o Flow
      // só guarda imagem/vídeo em projeto). Checagem dupla pelo requestData.
      const isImage = !!m.image || !!req.imageGenerationRequestData;
      const prompt =
        m.image?.generatedImage?.prompt ||
        m.video?.generatedVideo?.prompt ||
        (Array.isArray(req.promptInputs) && req.promptInputs[0]?.textInput) ||
        "";
      return {
        name: m.name,
        kind: isImage ? "image" : "video",
        prompt: String(prompt),
        createTime: m.mediaMetadata?.createTime || "",
        workflowId: m.workflowId || "",
        url: MEDIA_REDIRECT_URL + m.name,
      };
    });
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) {
      return;
    }
    if (message?.type === "FLOW_API_LIST_MEDIA") {
      fetchProjectMediaList()
        .then((media) => sendResponse({ ok: true, media }))
        .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true;
    }
    if (message?.type === "FLOW_BATCH_PING") {
      sendResponse({ ok: true, href: location.href });
      return;
    }
    if (message?.type === "FLOW_BATCH_RUN") {
      runQueue(message)
        .then((result) => sendResponse(result))
        .catch((e) => sendResponse({ error: String(e?.message || e) }));
      return true;
    }
    if (message?.type === "FLOW_BATCH_STOP") {
      runToken++;
      setKeepAlive(false);
      sendResponse({ ok: true });
    }

    if (message?.type === "FLOW_KEEPALIVE") {
      setKeepAlive(message.on !== false);
      sendResponse({ ok: true, state: !!keepAlive });
      return;
    }

    if (message?.type === "FLOW_GET_AGENT_MODE") {
      const agentBtn = Array.from(document.querySelectorAll("button[aria-pressed]"))
        .find(b => /agent/i.test(b.textContent));
      const isOn = agentBtn?.getAttribute("aria-pressed") === "true";
      const found = !!agentBtn;
      sendResponse({ found, isOn });
      return;
    }

    if (message?.type === "FLOW_DISABLE_AGENT_MODE") {
      (async function () {
        const getAgentBtn = () =>
          Array.from(document.querySelectorAll("button[aria-pressed]"))
            .find(b => /agent/i.test(b.textContent));

        const btn = getAgentBtn();

        // Already off or not found
        if (!btn || btn.getAttribute("aria-pressed") !== "true") {
          sendResponse({ ok: true, skipped: true });
          return;
        }

        // Click in main world via background scripting (bypasses isolated world)
        const clickRes = await chrome.runtime.sendMessage({ type: "MAIN_WORLD_AGENT_CLICK" });
        log("Agent click result:", JSON.stringify(clickRes));

        // Wait up to 3s for aria-pressed to flip to false
        for (let i = 0; i < 15; i++) {
          await sleep(200);
          const b = getAgentBtn();
          if (!b || b.getAttribute("aria-pressed") === "false") {
            sendResponse({ ok: true });
            return;
          }
        }

        sendResponse({ ok: false, error: "Agent mode still on after click" });
      })();
      return true;
    }

    if (message?.type === "FLOW_GET_TILE_COUNT") {
      const kind = message.mediaKind === "video" ? "video" : "image";
      const realSrcs = getGeneratedMedia(kind)
        .map(el => el.src || el.currentSrc || "")
        .filter(src => src && src.startsWith('http'));
      sendResponse({
        count: realSrcs.length,
        srcs: realSrcs,
        failCount: countFailCards(),
      });
      return;
    }

    // Detecta se o Flow está no modo Vídeo (o botão de saída no rodapé mostra
    // "Vídeo · 16:9 · 1x" no modo vídeo, ou "Imagem…" no modo imagem). Usado pra
    // avisar o usuário antes de iniciar a fila de vídeos.
    if (message?.type === "FLOW_GET_OUTPUT_MODE") {
      let mode = "unknown";
      const btns = Array.from(document.querySelectorAll("button")).filter(b => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.bottom > window.innerHeight - 160;
      });
      for (const b of btns) {
        const txt = (b.textContent || "").trim().toLowerCase();
        if (/^v[ií]deo/.test(txt)) { mode = "video"; break; }
        if (/^imagem|^image/.test(txt)) { mode = "image"; break; }
      }
      sendResponse({ mode });
      return;
    }

    if (message?.type === "FLOW_WAIT_GENERATION") {
      // `seen` = TODAS as imagens já baixadas em prompts anteriores (conjunto
      // global acumulado pelo painel). Isso impede que uma imagem de um prompt
      // anterior — que só terminou de carregar agora — seja atribuída a ESTE
      // prompt (a causa do embaralhamento). `beforeSrcs` mantido p/ retrocompat.
      const seen            = new Set(message.seenSrcs || message.beforeSrcs || []);
      const beforeFailCount = message.beforeFailCount ?? 0;
      // Vídeo demora mais que imagem — timeout maior por padrão no modo vídeo.
      const mediaKind       = message.mediaKind === "video" ? "video" : "image";
      const timeout         = message.timeoutMs ?? (mediaKind === "video" ? 300000 : 180000);
      const SETTLE_MS       = 2500; // espera estabilizar antes de capturar

      // src real de uma mídia (img usa .src; video usa .src||.currentSrc)
      function mediaSrc(el) { return el.src || el.currentSrc || ""; }
      // identidade do asset = ?name=… (um vídeo aparece como <video> E como
      // <img> thumbnail com o MESMO name — precisamos contar como UM só)
      function mediaName(src) { try { return new URL(src).searchParams.get("name") || src; } catch { return src; } }

      // names já baixados em prompts anteriores (derivados das srcs vistas)
      const seenNames = new Set(); seen.forEach(s => seenNames.add(mediaName(s)));

      // Só mídias HTTP novas, em ordem do DOM, deduplicadas por name
      function getNewImageUrls() {
        const dedup = new Set();
        const urls = [];
        for (const el of getGeneratedMedia(mediaKind)) {
          const src = mediaSrc(el);
          if (!src || !src.startsWith("http")) continue;
          const name = mediaName(src);
          if (seenNames.has(name) || dedup.has(name)) continue;
          dedup.add(name);
          urls.push(src);
        }
        return urls;
      }

      // Containers roláveis da página (janela + áreas internas com scroll).
      function getScrollers() {
        const out = [document.scrollingElement || document.documentElement];
        document.querySelectorAll('main, [role="main"], [class*="scroll" i]').forEach(el => {
          if (el.scrollHeight > el.clientHeight + 10) out.push(el);
        });
        return out;
      }

      // Traz o tile da mídia pro centro e dispara hover — o Flow deixa o <video>
      // 0×0 até interagir; isso força ele a montar e expor o src real (mp4), em
      // vez de cairmos na miniatura (poster) que não é o vídeo.
      function nudgeTile(el) {
        try {
          el.scrollIntoView({ block: "center" });
          const tile = el.closest('[role="listitem"], li, article, div') || el;
          tile.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
          tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          tile.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
        } catch { /* ignore */ }
      }

      // Sweep COMPLETO: percorre cada container do fundo ao topo em passos, com
      // pequenas pausas, FORÇANDO a lista virtualizada do Flow a montar TODOS os
      // tiles — não importa se a geração nova aparece no topo ou embaixo. Isto
      // resolve o caso em que o vídeo gerado ficava fora da tela e só baixava
      // depois de o usuário rolar a página até o topo na mão.
      async function sweepScroll() {
        for (const sc of getScrollers()) {
          const max = sc.scrollHeight - sc.clientHeight;
          if (max <= 0) continue;
          const STEPS = 5;
          for (let s = STEPS; s >= 0; s--) {           // fundo → topo
            sc.scrollTop = Math.round((max * s) / STEPS);
            sc.dispatchEvent(new Event("scroll", { bubbles: true }));
            await sleep(90);
          }
        }
        // Garante que cada mídia exponha seu src (em especial o <video> mais novo).
        for (const el of getGeneratedMedia(mediaKind)) nudgeTile(el);
        await sleep(90);
        // O item MAIS NOVO nasce no TOPO. Quando a lista passa de ~10, o Flow
        // VIRTUALIZA (desmonta o que está fora da tela). O nudge acima deixava o
        // scroll embaixo, então o vídeo novo — no topo — ficava fora do DOM e
        // NAO era detectado (travava depois do ~10o). Aqui a gente VOLTA AO TOPO,
        // monta os primeiros tiles e expoe o src deles antes de capturar.
        for (const sc of getScrollers()) {
          sc.scrollTop = 0;
          sc.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
        await sleep(160);
        for (const el of getGeneratedMedia(mediaKind).slice(0, 5)) nudgeTile(el);
        for (const sc of getScrollers()) sc.scrollTop = 0;   // fica no topo p/ o considerSettle
        await sleep(140);
      }

      // Versão rápida/síncrona só pro pré-check inicial.
      function triggerLazyLoad() {
        for (const sc of getScrollers()) {
          sc.scrollTop = sc.scrollHeight;
          sc.scrollTop = 0;
        }
        const media = getGeneratedMedia(mediaKind);
        if (media.length) media[media.length - 1].scrollIntoView({ block: "nearest" });
      }

      function hasNewFailure() {
        return countFailCards() > beforeFailCount;
      }

      // Texto do card de erro do Flow — pra mostrar o MOTIVO real ao usuário
      // (ex.: limite/cota atingido) em vez de um "falhou" genérico.
      function getFailReason() {
        let reason = "";
        document.querySelectorAll("button span").forEach(function (span) {
          if (span.children.length === 0 && span.textContent.trim() === "Retry") {
            let node = span.closest("div");
            for (let up = 0; up < 4 && node && node.parentElement; up++) node = node.parentElement;
            const txt = (node ? node.innerText : "")
              .replace(/\s+/g, " ").replace(/\bRetry\b/g, "").trim();
            if (txt) reason = txt.slice(0, 160);
          }
        });
        return reason;
      }

      // Só considera FALHA se NÃO apareceu imagem nova junto. O Flow às vezes
      // mostra um "Retry" por um instante enquanto a imagem ainda carrega; se a
      // imagem veio, isso é SUCESSO, não erro — evita parar a fila à toa.
      function handleFailure() {
        if (getNewImageUrls().length > 0) return false;
        finish({ failed: true, reason: getFailReason() });
        return true;
      }

      // ── Sinais de conclusão alternativos (fallback) ───────────────────────
      // Detectam fim de geração quando o <img> com alt localizado ainda não
      // apareceu — frequente em prompts COM imagem de referência (ex.: prompt 5
      // "woman gardener"). Verificados a cada ciclo de ~2 s pelo pollLoop.
      // Seletores testados no DOM real do Google Flow:
      //   S1 — qualquer botão com aria-label contendo "download" ou "Download"
      //   S2 — qualquer elemento com data-testid contendo "download"
      //   S3 — desaparecimento de spinners/loaders visíveis (class loading/spinner/progress)
      //   S4 — novo card de mídia do labs.google sem restrição de tamanho
      const _spinnerSel = '[class*="loading" i],[class*="spinner" i],[class*="progress" i],[role="progressbar"]';
      const _initialSpinnerCount = Array.from(document.querySelectorAll(_spinnerSel)).filter(el => isVisible(el)).length;

      function checkGenerationDoneSignals() {
        // S1 + S2 — Botão/elemento de download apareceu
        try {
          const dl = document.querySelector(
            'button[aria-label*="download" i],' +
            'button[aria-label="Download"],' +
            '[data-testid*="download" i],' +
            'a[aria-label*="download" i]'
          );
          if (dl) return "download_button";
        } catch {}

        // S3 — Todos os spinners/loaders visíveis desapareceram desde o envio
        try {
          const vis = Array.from(document.querySelectorAll(_spinnerSel)).filter(el => isVisible(el)).length;
          if (_initialSpinnerCount > 0 && vis === 0) return "spinner_gone";
        } catch {}

        // S4 — Novo card de mídia do labs.google (sem restrição de tamanho)
        try {
          for (const img of document.querySelectorAll("img")) {
            const src = img.src || "";
            if (!isLabsMediaSrc(src)) continue;
            if (!seenNames.has(mediaName(src))) return "new_media_card";
          }
          for (const vid of document.querySelectorAll("video")) {
            const src = vid.src || vid.currentSrc || "";
            if (!isLabsMediaSrc(src)) continue;
            if (!seenNames.has(mediaName(src))) return "new_media_card";
          }
        } catch {}

        return null;
      }

      let resolved = false;
      let polling = true;
      let settleTimer = null;
      let lastSeenCount = -1;
      let fallbackSettling = false;

      function finish(result) {
        if (resolved) return;
        resolved = true;
        polling = false;
        clearTimeout(timer);
        clearTimeout(settleTimer);
        observer.disconnect();
        sendResponse(result);
      }

      // Quando aparece imagem nova, NÃO retorna na hora: espera SETTLE_MS sem o
      // número de novas mudar — assim, se o Flow gerar mais de uma, capturamos
      // o conjunto completo de uma vez e o painel baixa só a primeira (a deste
      // prompt), marcando todas como vistas. Resolve o embaralhamento.
      // Fallback: sinais alternativos detectam conclusão mesmo quando o alt do
      // <img> não bate (caso de geração COM referência — "woman gardener" etc.).
      function considerSettle() {
        const urls = getNewImageUrls();
        if (urls.length > 0) {
          fallbackSettling = false;
          if (urls.length !== lastSeenCount) {
            // ainda crescendo — reinicia a contagem de estabilização
            lastSeenCount = urls.length;
            clearTimeout(settleTimer);
            settleTimer = setTimeout(() => {
              const finalUrls = getNewImageUrls();
              if (finalUrls.length > 0) finish({ done: true, newUrls: finalUrls });
            }, SETTLE_MS);
          }
          return;
        }

        // Sem URLs via detecção primária — testa sinais alternativos (S1-S4)
        if (fallbackSettling) return;
        const signal = checkGenerationDoneSignals();
        if (signal) {
          log(`Sinal de conclusão detectado: "${signal}" — aguardando sweep+settle para capturar URLs`);
          fallbackSettling = true;
          clearTimeout(settleTimer);
          settleTimer = setTimeout(async () => {
            await sweepScroll();
            const finalUrls = getNewImageUrls();
            if (finalUrls.length > 0) {
              finish({ done: true, newUrls: finalUrls });
            } else {
              log("Sinal disparou mas sem URLs após sweep — avançando fila sem mídia neste prompt");
              finish({ done: true, newUrls: [] });
            }
          }, SETTLE_MS);
        }
      }

      triggerLazyLoad();
      if (hasNewFailure() && getNewImageUrls().length === 0) {
        sendResponse({ failed: true, reason: getFailReason() });
        return;
      }
      considerSettle();

      const timer = setTimeout(() => {
        log("TIMEOUT — avançando para próximo prompt");
        finish({ timeout: true });
      }, timeout);

      // Loop de varredura auto-agendado: sweep completo + checagem de sinais a
      // cada ~2 s (sweep ≈ 900 ms + sleep 1100 ms). O await garante que um
      // sweep termine antes do próximo começar.
      (async function pollLoop() {
        while (polling && !resolved) {
          await sweepScroll();
          if (resolved) break;
          if (hasNewFailure() && handleFailure()) return;
          considerSettle(); // inclui checkGenerationDoneSignals() via fallback
          await sleep(1100); // sweep (~900 ms) + sleep(1100) ≈ 2 s entre ciclos
        }
      })();

      // O MutationObserver pega mudanças de DOM na hora e NÃO sofre throttle de
      // timer, então a captura é rápida mesmo com a aba em segundo plano.
      const observer = new MutationObserver(function() {
        if (hasNewFailure() && handleFailure()) return;
        considerSettle();
      });

      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["alt", "src"],
      });

      return true;
    }
  });

  log("Content script ready on", location.href);
})();
