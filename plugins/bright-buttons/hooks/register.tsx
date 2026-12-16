import type { EngineInterface as Engine, Register } from 'claude-code'

// ---- The thumb, ⌾, C and H (formerly the handoff-button mod) ----
// The thumb, ⌾ (advisor), C (compact, with the cache's hourglass) and H (handover). The path buttons
// below draw the band and the settings pane; cfg holds what the settings decide for these buttons.

const SESSIONS = 'ccd_session_mgmt'
const VERSION = /\s\[([A-Za-z])\]\s*$/
const AFTER_CLEAR_MS = 2000
const IMPORT_MAX_CHARS = 200000
const IMPORT_PANE = 'import-chat'
const EDGE_SUBPATH = '\\Microsoft\\Edge\\Application\\msedge.exe'

// Resolved per machine and user on first use: no user name or install path is baked in.
let EXPORT_DIR = ''
let EDGE = ''

async function resolvePaths($: Engine) {
  if (EXPORT_DIR === '') {
    const home = (await $.env.get('USERPROFILE')) ?? 'C:\\Users\\Public'
    EXPORT_DIR = home + '\\Documents\\Claude Handoffs'
  }
  if (EDGE === '') {
    const candidates = [
      ((await $.env.get('ProgramFiles(x86)')) ?? 'C:\\Program Files (x86)') + EDGE_SUBPATH,
      ((await $.env.get('ProgramFiles')) ?? 'C:\\Program Files') + EDGE_SUBPATH,
    ]
    for (const candidate of candidates) {
      if (await $.fs.exists(candidate)) {
        EDGE = candidate
        break
      }
    }
  }
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map(block => block.text ?? '').join('\n')

let isRunning = false
let logText = ''
type Back = { id: string; title: string; path: string; pdf?: string }

// The handoff waiting for the cleared chat. It sits in the store (and as a file beside the export),
// not in memory: the app may end the process instead of clearing it, and memory goes with it. The
// next start of the chat (SessionStart, a /clear, or the first band drawn) takes it, once.
const PENDING = 'pending-handoff'
const PENDING_MAX_MS = 12 * 60 * 60 * 1000
type Pending = { title: string; text: string; back: Back; at: number }
let pendingChecked = ''

// The pending handoff if it is meant for a chat titled title (or any chat on a /clear), and
// removed from the store, so it goes in once.
async function takePending($: Engine, title: string | undefined, isClear: boolean) {
  const pending = (await $.store.get(PENDING)) as Pending | null | undefined
  if (pending === undefined || pending === null) {
    return undefined
  }
  if (Date.now() - pending.at > PENDING_MAX_MS) {
    await $.store.delete(PENDING)
    await log($, 'pending handoff too old, dropped')
    return undefined
  }
  if (!isClear && title !== pending.title) {
    return undefined
  }
  await $.store.delete(PENDING)
  return pending
}
let backTo: Back | undefined
let backFor = ''

// Drops what the app injects into user messages (system reminders, command
// caveats), which the person never typed.
const cleanRow = (text: string) =>
  text
    .replace(/<(system-reminder|local-command-caveat)>[\s\S]*?<\/\1>/g, '')
    .trim()

const escapeHtml =(text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// Prints the chat to a PDF with headless Edge; undefined when that fails.
async function makePdf(
  $: Engine,
  title: string,
  messages: readonly { role: string; text: string; toolUses: readonly { tool: string }[] }[],
  pdfPath: string,
) {
  if (EDGE === '') {
    await log($, 'pdf skipped: Microsoft Edge not found')
    return undefined
  }
  try {
    const rows = messages
      .filter(m => m.text.trim() !== '' || m.toolUses.length > 0)
      .map(m => {
        const who = m.role === 'user' ? 'Du' : 'Claude'
        const tools = m.toolUses.length === 0
          ? ''
          : `<div class="tools">${m.toolUses.map(use => escapeHtml(use.tool)).join(' · ')}</div>`
        return `<div class="msg ${m.role}"><div class="who">${who}</div><div class="text">${escapeHtml(m.text)}</div>${tools}</div>`
      })
      .join('\n')
    const html =
      `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>` +
      'body{font:11pt/1.45 "Segoe UI",sans-serif;color:#222;margin:0}' +
      'h1{font-size:16pt;margin:0 0 4pt}.date{color:#888;font-size:9pt;margin-bottom:14pt}' +
      '.msg{margin:0 0 10pt;padding:8pt 10pt;border-radius:6pt;break-inside:avoid-page}' +
      '.user{background:#f1efe8}.assistant{border-left:3pt solid #d97757}' +
      '.who{font-weight:600;font-size:9pt;color:#666;margin-bottom:3pt}' +
      '.text{white-space:pre-wrap;word-wrap:break-word}.tools{color:#999;font-size:8.5pt;margin-top:4pt}' +
      '@page{margin:16mm}</style></head><body>' +
      `<h1>${escapeHtml(title)}</h1><div class="date">${new Date().toLocaleString('de-DE')}</div>${rows}</body></html>`
    const htmlPath = EXPORT_DIR + '\\.tmp\\chat.html'
    await $.fs.write(htmlPath, html)
    const url = 'file:///' + encodeURI(htmlPath.replace(/\\/g, '/'))
    const ran = await $.process.run([
      EDGE,
      '--headless=new',
      '--disable-gpu',
      '--no-pdf-header-footer',
      '--user-data-dir=' + EXPORT_DIR + '\\.tmp\\edge-profile',
      '--print-to-pdf=' + pdfPath,
      url,
    ], { timeoutMs: 90000 })
    if (!(await $.fs.exists(pdfPath))) {
      await log($, 'pdf failed: exit ' + ran.exitCode + ' ' + ran.stderr.slice(0, 300))
      return undefined
    }
    await log($, 'pdf ok: ' + pdfPath)
    return pdfPath
  } catch (error) {
    await log($, 'pdf error: ' + String(error))
    return undefined
  }
}

async function openPdf($: Engine, back: Back) {
  if (back.pdf === undefined || !(await $.fs.exists(back.pdf))) {
    $.ui.toast('Fuer "' + back.title + '" gibt es kein PDF. Mit /import-chat kannst du den Verlauf laden.')
    return
  }
  try {
    // explorer.exe opens the file in the default PDF viewer; its exit code means nothing.
    await $.process.run(['explorer.exe', back.pdf])
    await log($, 'opened pdf: ' + back.pdf)
  } catch (error) {
    await log($, 'open pdf failed: ' + String(error))
    $.ui.toast('PDF liess sich nicht oeffnen: ' + back.pdf)
  }
}

// C button: runs /compact straight away. The desktop app's session is headless, where
// $.session.compact is refused, so the command runs as /compact does; a typed /compact is the last resort.
async function compact($: Engine) {
  try {
    const ran = await $.command.run({ command: 'compact' })
    await log($, 'compact via command: ' + JSON.stringify(ran).slice(0, 200))
    return
  } catch (error) {
    await log($, 'compact command error: ' + String(error))
  }
  try {
    await $.prompt.submit({ text: '/compact', asUser: true })
    await log($, 'compact submitted as prompt')
  } catch (error) {
    await log($, 'compact prompt error: ' + String(error))
    $.ui.toast('Compact ging nicht: ' + String(error).slice(0, 200))
  }
}

// ⌾ button: runs /advisor <model> straight away, the same way C runs /compact.
async function advisor($: Engine) {
  const model = advisorModel
  try {
    const ran = await $.command.run({ command: 'advisor', args: model })
    await log($, 'advisor via command: ' + JSON.stringify(ran).slice(0, 200))
    return
  } catch (error) {
    await log($, 'advisor command error: ' + String(error))
  }
  try {
    await $.prompt.submit({ text: '/advisor ' + model, asUser: true })
    await log($, 'advisor submitted as prompt')
  } catch (error) {
    await log($, 'advisor prompt error: ' + String(error))
    $.ui.toast('Advisor ging nicht: ' + String(error).slice(0, 200))
  }
}

// ↗ button: asks for a handover in a new chat (the global skill handover-next writes the handover,
// starts the chat one letter up and carries group and pin over). The text goes in the prompt box for
// the person to send with Enter: the app starts a new chat only on the person's own words, and every
// prompt a mod submits stays the mod's (asUser too). Tested 2026-11-30: start_session called by the mod
// itself after the turn is refused the same way, and no API sends the box.
const NEXT_PROMPT = 'Handover und neuer Chat (Skill handover-next).'
async function askNext($: Engine) {
  try {
    const filled = await $.prompt.fill({ text: NEXT_PROMPT })
    if (filled.isFilled) {
      $.ui.toast('Enter druecken: Handover & New Chat')
    } else {
      $.ui.toast('Eingabefeld nicht frei. Tippe: ' + NEXT_PROMPT)
    }
  } catch (error) {
    $.ui.toast('Handover & New Chat ging nicht: ' + String(error).slice(0, 200))
  }
}

// H button: asks for a handover, as if the person had typed it. It runs once the chat is idle.
async function askHandover($: Engine) {
  try {
    await $.prompt.submit({ text: 'Bitte schreib ein Handover.', asUser: true })
  } catch (error) {
    $.ui.toast('Handover ging nicht: ' + String(error).slice(0, 200))
  }
}

async function log($: Engine, line: string) {
  await resolvePaths($)
  logText += new Date().toISOString() + ' ' + line + '\n'
  try {
    await $.fs.write(EXPORT_DIR + '\\handoff-log.txt', logText)
  } catch {
    // logging must never break the handoff
  }
}

async function handoff($: Engine, isWorking: boolean) {
  if (isWorking) {
    $.ui.toast('Handoff: erst warten, bis der Chat fertig geantwortet hat.')
    return
  }
  if (isRunning) {
    $.ui.toast('Handoff laeuft bereits.')
    return
  }
  isRunning = true
  await resolvePaths($)
  logText = ''
  await log($, 'start')

  try {
    const info = await $.mcp.call(SESSIONS, 'get_session', { session_id: 'self' })
    let title = 'Chat'
    try {
      title = JSON.parse(textOf(info)).title ?? title
    } catch {
      // keep the fallback title
    }

    const match = VERSION.exec(title)
    const base = match ? title.slice(0, match.index) : title
    // Letters are lower case since 2026-12-08; an old upper-case one goes on in lower case ([B] -> [c]).
    const letter = (match?.[1] ?? 'a').toLowerCase()
    const next = String.fromCharCode(letter.charCodeAt(0) + 1)
    const oldTitle = match ? title : `${base} [a]`
    const newTitle = `${base} [${next}]`

    // 1. Export the whole conversation, before compaction shortens it.
    const messages = (await $.session.messages()).map(m => ({ ...m, text: cleanRow(m.text) }))
    const body = messages
      .filter(m => m.text !== '' || m.toolUses.length > 0)
      .map(m => {
        const tools = m.toolUses.map(use => `  [tool] ${use.tool}`).join('\n')
        return `### ${m.role}\n${m.text}${tools === '' ? '' : `\n${tools}`}`
      })
      .join('\n\n')
    const fileName = oldTitle.replace(/[\\/:*?"<>|]/g, '_') + '.txt'
    const path = EXPORT_DIR + '\\' + fileName
    await $.fs.write(path, `${oldTitle}\n\n${body}\n`)
    await log($, 'export ok: ' + path)
    const pdf = await makePdf($, oldTitle, messages, EXPORT_DIR + '\\' + fileName.replace(/\.txt$/, '.pdf'))

    // 2. Summarise: $.session.compact is not available in the desktop app, so ask the model.
    await log($, 'summary start')
    const ask =
      'Schreibe eine Uebergabe fuer einen neuen Chat: Ziel, Stand, getroffene Entscheidungen, offene Punkte, wichtige Dateien und Pfade, naechste Schritte. Knapp, nur die Uebergabe.'
    let summary = ''
    try {
      const forked = await $.model.fork({ prompt: ask })
      if (forked.isAnswered) {
        summary = forked.text
      } else {
        await log($, 'fork failed: ' + forked.reason)
        const done = await $.model.complete({
          model: 'haiku',
          prompt: ask + '\n\nChat:\n' + body.slice(-60000),
        })
        summary = done.isAnswered ? done.text : ''
        await log($, 'complete answered: ' + done.isAnswered)
      }
    } catch (error) {
      await log($, 'summary error: ' + String(error))
    }
    if (summary === '') {
      summary = '(Keine Zusammenfassung moeglich, lies den vollen Verlauf in der Datei.)'
    }
    await log($, 'summary ok, ' + summary.length + ' chars')

    // 3. Rename, then clear; the handoff goes in once the cleared chat is up.
    await $.mcp.call(SESSIONS, 'set_session_title', { session_id: 'self', title: newTitle })
    const summaryPath = EXPORT_DIR + '\\' + fileName.replace(/\.txt$/, '.handoff.md')
    await $.fs.write(summaryPath, `# Handoff aus "${oldTitle}"\n\n${summary}\n`)
    const text =
      `Handoff aus dem vorherigen Chat "${oldTitle}" (voller Verlauf: ${path}, Uebergabe: ${summaryPath}):\n\n${summary}\n\n` +
      'Nutze diese Uebergabe als Kontext und mach bei der naechsten Nachricht genau da weiter.'
    const pending: Pending = { title: newTitle, text, back: { id: await $.session.id(), title: oldTitle, path, pdf }, at: Date.now() }
    await $.store.set(PENDING, pending)
    await log($, 'title ok, handoff stored (' + summaryPath + '), clearing')
    // /clear first, as if typed: it clears now and fires session.end 'clear'. The app's clear_session
    // waits for a turn to end, and outside one the app only ends the process, the chat left as it was.
    let isCleared = false
    try {
      const ran = await $.command.run({ command: 'clear' })
      isCleared = true
      await log($, 'clear ran: ' + JSON.stringify(ran).slice(0, 200))
    } catch (error) {
      await log($, '/clear refused: ' + String(error).slice(0, 300))
    }
    if (!isCleared) {
      const cleared = await $.mcp.call(SESSIONS, 'clear_session', { session_id: 'self' })
      await log($, 'fallback clear_session: ' + textOf(cleared).slice(0, 200))
    }
  } catch (error) {
    isRunning = false
    await log($, 'error: ' + String(error))
    $.ui.toast(`Handoff fehlgeschlagen: ${String(error).slice(0, 200)}`)
  }
}

// Loads an exported chat into this one: hidden for the user, read by the model,
// plus a one-line notice so the user sees that it happened.
async function importChat($: Engine, path: string, title: string) {
  await resolvePaths($)
  try {
    const whole = String(await $.fs.read(path))
    const isCut = whole.length > IMPORT_MAX_CHARS
    const text = isCut ? whole.slice(-IMPORT_MAX_CHARS) : whole
    const appended = await $.session.append({
      message: {
        type: 'user',
        content: [{
          type: 'text',
          text:
            `Importierter Verlauf aus dem frueheren Chat "${title}" (Datei: ${path}` +
            (isCut ? ', nur das Ende, gekuerzt' : '') +
            '). Nutze ihn als Kontext fuer die naechsten Nachrichten:\n\n' + text,
        }],
      },
    })
    if ('deny' in appended && appended.deny !== undefined) {
      await log($, 'import denied: ' + appended.deny)
      $.ui.toast('Import abgelehnt: ' + appended.deny)
      return
    }
    await $.session.append({
      message: {
        type: 'system',
        content: [{
          type: 'text',
          text: `Verlauf von "${title}" geladen (${Math.round(text.length / 1000)}k Zeichen${isCut ? ', gekuerzt' : ''}).`,
        }],
      },
    })
    await log($, 'imported: ' + path + ' (' + text.length + ' chars)')
  } catch (error) {
    await log($, 'import failed: ' + String(error))
    $.ui.toast('Import fehlgeschlagen: ' + String(error).slice(0, 200))
  }
}

async function exportedChats($: Engine) {
  await resolvePaths($)
  const entries = await $.fs.list(EXPORT_DIR).catch(() => [])
  return entries
    .filter(entry => entry.kind === 'file' && entry.name.endsWith('.txt') && entry.name !== 'handoff-log.txt')
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
}

// The band's buttons, their dim hover hints, and what a press runs.
// ⌾ runs /advisor (a right click picks its model). The cache button shows the prompt cache's time
// left (a click renews it now, a right click turns auto-renew on or off). The context button shows the
// context still free and runs its mode: compact, handover, or handover with log and clear (a right
// click shows the modes and the compact-when-idle switch). The ids 'compact' and 'handover' stay
// those of the cache and the context button, as the stored settings name them.
type ButtonId = 'back' | 'advisor' | 'custom' | 'compact' | 'handover' | 'yes' | 'idle' | 'gpu'
const BUTTONS: readonly string[] = ['back', 'advisor', 'custom', 'compact', 'handover', 'yes', 'idle', 'gpu']
const MODELS = ['fable', 'opus', 'sonnet', 'haiku'] as const
type Model = (typeof MODELS)[number]
const MODEL_NAMES: Record<Model, string> = { fable: 'Fable', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' }
let advisorModel: Model = 'opus'
let isPicking = false
let isLoaded = false
// The chat the advisor model, compact-when-idle and auto-renew were read for: all are set per chat.
let chatLoaded = ''

// What the context button runs, from chat to chat.
const CONTEXT_MODES = ['compact', 'handover', 'full', 'next'] as const
type ContextMode = (typeof CONTEXT_MODES)[number]
// The modes the right-click menu offers. 'full' (handover, log & clear) is hidden for now: the code
// stays, a chat set to it before falls back to 'handover'.
const SHOWN_MODES: readonly ContextMode[] = ['compact', 'handover', 'next']
const CONTEXT_MODE_NAMES: Record<ContextMode, string> = { compact: 'Compact', handover: 'Handover', full: 'Handover, Log & Clear', next: 'Handover & New Chat' }
let contextMode: ContextMode = 'handover'
let isContextMenu = false

// Compact when idle (per chat): once a reply is done and nothing new comes for idleMinutes, the chat
// is compacted if its context is at least idlePercent full. A red dot on the context button.
// Auto-renew (per chat): renewLead minutes before the cache's time is up, a short message keeps the
// cache alive, renewMax times in a row at most (a message of the person's counts again from 0).
// A red dot on the cache button.
let isIdleCompact = false
let isAutoRenew = false
let isTurnRunning = false
let idleTimer: { cancel: () => void } | undefined
let renewTimer: { cancel: () => void } | undefined
let renewCount = 0
let isRenewSent = false
const RENEW_TEXT = 'Cache keep-alive, nothing to do. Reply with just: ok'

// The thumb's answer, typed into the chat as if the person had, in the language of the settings.
const LANGUAGES = ['en', 'es', 'zh', 'fr', 'uk', 'ja', 'ko', 'de'] as const
type Language = (typeof LANGUAGES)[number]
const LANGUAGE_NAMES: Record<Language, string> = {
  en: 'English', es: 'Español', fr: 'Français', uk: 'Українська',
  ja: '日本語', ko: '한국어', zh: '中文', de: 'Deutsch',
}
const YES: Record<Language, string> = {
  en: 'Yes, please', es: 'Sí, por favor', fr: "Oui, s'il te plaît", uk: 'Так, будь ласка',
  ja: 'はい、お願いします', ko: '네, 부탁해요', zh: '好的，麻烦了', de: 'Ja, bitte',
}
// Small flags for the language list: plain drawings, since Windows draws no flag emoji.
const FLAGS: Record<Language, string> = {
  en: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 16"><rect width="24" height="16" fill="#012169"/><path d="M0 0L24 16M24 0L0 16" stroke="#fff" stroke-width="3.2"/><path d="M0 0L24 16M24 0L0 16" stroke="#C8102E" stroke-width="1.1"/><path d="M12 0V16M0 8H24" stroke="#fff" stroke-width="5"/><path d="M12 0V16M0 8H24" stroke="#C8102E" stroke-width="3"/></svg>',
  es: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 16"><rect width="24" height="16" fill="#AA151B"/><rect y="4" width="24" height="8" fill="#F1BF00"/></svg>',
  fr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 16"><rect width="24" height="16" fill="#fff"/><rect width="8" height="16" fill="#0055A4"/><rect x="16" width="8" height="16" fill="#EF4135"/><rect x="0.25" y="0.25" width="23.5" height="15.5" fill="none" stroke="#bbb" stroke-width="0.5"/></svg>',
  uk: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 16"><rect width="24" height="16" fill="#FFD700"/><rect width="24" height="8" fill="#0057B7"/></svg>',
  ja: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 16"><rect width="24" height="16" fill="#fff"/><circle cx="12" cy="8" r="4.8" fill="#BC002D"/><rect x="0.25" y="0.25" width="23.5" height="15.5" fill="none" stroke="#bbb" stroke-width="0.5"/></svg>',
  ko: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 16"><rect width="24" height="16" fill="#fff"/><circle cx="12" cy="8" r="4" fill="#0047A0"/><path d="M8.67 5.78A4 4 0 0 1 15.33 10.22A2 2 0 0 1 12 8A2 2 0 0 0 8.67 5.78Z" fill="#CD2E3A"/><g transform="translate(5.2 3.6) rotate(-56)" fill="#000"><rect x="-1.6" y="-1.15" width="3.2" height="0.55"/><rect x="-1.6" y="-0.30" width="3.2" height="0.55"/><rect x="-1.6" y="0.55" width="3.2" height="0.55"/></g><g transform="translate(18.8 3.6) rotate(56)" fill="#000"><rect x="-1.6" y="-1.15" width="3.2" height="0.55"/><rect x="-1.6" y="-0.30" width="3.2" height="0.55"/><rect x="-1.6" y="0.55" width="3.2" height="0.55"/></g><g transform="translate(5.2 12.4) rotate(56)" fill="#000"><rect x="-1.6" y="-1.15" width="3.2" height="0.55"/><rect x="-1.6" y="-0.30" width="3.2" height="0.55"/><rect x="-1.6" y="0.55" width="3.2" height="0.55"/></g><g transform="translate(18.8 12.4) rotate(-56)" fill="#000"><rect x="-1.6" y="-1.15" width="3.2" height="0.55"/><rect x="-1.6" y="-0.30" width="3.2" height="0.55"/><rect x="-1.6" y="0.55" width="3.2" height="0.55"/></g><rect x="0.25" y="0.25" width="23.5" height="15.5" fill="none" stroke="#bbb" stroke-width="0.5"/></svg>',
  zh: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 16"><rect width="24" height="16" fill="#EE1C25"/><path fill="#FFFF00" d="M4.00 1.60 L4.54 3.26 L6.28 3.26 L4.87 4.28 L5.41 5.94 L4.00 4.92 L2.59 5.94 L3.13 4.28 L1.72 3.26 L3.46 3.26ZM8.27 0.85 L8.25 1.43 L8.80 1.63 L8.24 1.79 L8.22 2.37 L7.90 1.89 L7.34 2.05 L7.69 1.59 L7.37 1.11 L7.92 1.31ZM10.17 2.63 L9.90 3.15 L10.31 3.56 L9.74 3.47 L9.47 3.99 L9.38 3.42 L8.81 3.33 L9.33 3.06 L9.24 2.49 L9.65 2.90ZM10.35 5.33 L9.89 5.68 L10.09 6.23 L9.61 5.91 L9.15 6.26 L9.31 5.70 L8.83 5.38 L9.41 5.36 L9.57 4.80 L9.77 5.35ZM8.27 6.45 L8.25 7.03 L8.80 7.23 L8.24 7.39 L8.22 7.97 L7.90 7.49 L7.34 7.65 L7.69 7.19 L7.37 6.71 L7.92 6.91Z"/></svg>',
  de: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 16"><rect width="24" height="16" fill="#FFCE00"/><rect width="24" height="10.67" fill="#DD0000"/><rect width="24" height="5.33" fill="#000"/></svg>',
}
const yesText = () => cfg.thumbText.trim() || YES[cfg.language]

// What the settings decide: which buttons show, the idle and cache figures, the language, the
// thumb's own text (in that language), the advisor model a new chat starts with, the room for the hint.
type HandoffConfig = {
  thumb: boolean
  advisor: boolean
  compact: boolean
  handover: boolean
  idleMinutes: number
  idlePercent: number
  cacheMinutes: number
  renewLead: number
  renewMax: number
  language: Language
  advisorModel: Model
  textRoom: number
  thumbText: string
}
const cfg: HandoffConfig = {
  thumb: true,
  advisor: false,
  compact: true,
  handover: true,
  idleMinutes: 55,
  idlePercent: 50,
  cacheMinutes: 60,
  renewLead: 1,
  renewMax: 2,
  language: 'en',
  advisorModel: 'opus',
  textRoom: 10,
  thumbText: '',
}
// A thumb up drawn as the bright-buttons hand is: a thin grey outline.
const THUMB =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="none" stroke="#9a9a9a" stroke-width="1.3" ' +
  'stroke-linecap="round" stroke-linejoin="round" d="M7.4 21.2 H15.6 A1.3 1.3 0 0 0 15.6 18.6 A1.3 1.3 0 0 0 15.6 16 A1.3 1.3 0 0 0 15.6 13.4 A1.3 1.3 0 0 0 15.6 10.8 H10.9 L11.6 6.6 C11.9 4.6 11.2 3.1 10 3.1 C9.1 3.1 8.8 3.9 8.6 5 C8.2 7.4 7.2 9.4 5.4 10.8 C4.8 11.3 4.5 12 4.5 12.8 V18.4 C4.5 20 5.8 21.2 7.4 21.2 Z"/></svg>'
const THUMB_SIZE = 18
const C_DRAWN = 16

function hintText(id: ButtonId) {
  if (id === 'back') {
    return 'Previous chat (PDF)'
  }
  if (id === 'advisor') {
    return 'Advisor (' + MODEL_NAMES[advisorModel] + ')'
  }
  if (id === 'compact') {
    return 'Cache' + (minutesShown > 0 ? ' · ' + minutesShown + ' min' : isExpiredShown ? ' · expired' : '') +
      (isAutoRenew ? (renewCount > 0 ? ' · auto-renewed ' + renewCount + '×' : ' · auto-renew on') : '')
  }
  if (id === 'custom') {
    return (settings.customName.trim() || 'Custom button') + (isCustomStarting ? ' · starting…' : '') +
      (settings.customOpen.trim() === '' && settings.customStart.trim() === '' ? ' · set it up in the settings' : '')
  }
  if (id === 'idle') {
    return 'Compact when idle: ' + cfg.idleMinutes + ' min, context ≥ ' + cfg.idlePercent + ' %'
  }
  if (id === 'yes') {
    return yesText()
  }
  if (id === 'gpu') {
    if (!gpu.online) return 'Render-Queue offline'
    return 'GPU ' + gpu.util + ' % · VRAM frei ' + gpu.vramFree.toFixed(1) + ' GB' + (gpu.paused ? ' · pausiert' : '') +
      (gpu.running ? ' · läuft ' + gpu.running + ' (' + Math.floor(gpu.elapsed / 60) + ' min)' : ' · kein Render') +
      (gpu.waiting ? ' · ' + gpu.waiting + ' wartet' : '') + ' · Rechtsklick: ' + (gpu.paused ? 'weiter' : 'Pause')
  }
  const context = contextOf.get(chatLoaded)
  return CONTEXT_MODE_NAMES[contextMode] + (context !== undefined && context > 0 ? ' · context ' + context + ' %' : '') +
    (isIdleCompact ? ' · compact when idle' : '')
}
let hint: ButtonId | undefined
// Narrower than this (columns), the band leaves the thumb out first.
const THUMB_LEAST = 64
let lastIsWorking = false
let lastBack: Back | undefined
// Whether the thumb shows in a band this many columns wide.
const thumbFits = (columns: number) => cfg.thumb && !isPicking && !isContextMenu && columns >= THUMB_LEAST

// The context mode lasts from chat to chat; the advisor model, compact-when-idle and auto-renew belong
// to one chat each (a new chat starts with the settings' advisor model, both of the others off).
async function loadState($: Engine) {
  if (!isLoaded) {
    isLoaded = true
    const mode = (await $.store.get('context-mode')) as ContextMode | undefined
    contextMode = mode !== undefined && SHOWN_MODES.includes(mode) ? mode : 'handover'
  }
  const id = await $.session.id()
  if (chatLoaded === id) {
    return
  }
  chatLoaded = id
  const model = (await $.store.get('advisor-model:' + id)) as Model | undefined
  advisorModel = model !== undefined && MODELS.includes(model) ? model : cfg.advisorModel
  // Before 0.14 one mode of C held either: read it where the new keys are not set yet.
  const old = await $.store.get('c-mode:' + id)
  const idle = await $.store.get('idle-compact:' + id)
  const renew = await $.store.get('auto-renew:' + id)
  isIdleCompact = idle === true || (idle === undefined && old === 'idle')
  isAutoRenew = renew === true || (renew === undefined && old === 'renew')
  renewCount = 0
  // Another chat: its own waits.
  if (!isTurnRunning) {
    startIdle($)
  } else {
    stopIdle()
  }
}

// How long the prompt cache still holds: it lasts an hour from the end of the chat's last reply.
// One timer a minute draws the cache button again while any time is left.
const cacheFrom = new Map<string, number>()
let isTicking = false

function tick($: Engine) {
  if (isTicking) {
    return
  }
  isTicking = true
  $.clock.after(60 * 1000, async () => {
    isTicking = false
    $.ui.invalidate('ui.render')
    const now = await $.clock.now()
    if ([...cacheFrom.values()].some(from => now - from < cfg.cacheMinutes * 60000)) {
      tick($)
    }
  })
}

// When the chat's last reply ended, from its transcript (~/.claude/projects/<folder>/<id>.jsonl): for a
// chat whose last reply came before the store kept it (a new install, a reload mid-turn). 0 when unknown.
async function lastReplyAt($: Engine, id: string) {
  try {
    await resolvePlatform($)
    if (home === '') {
      return 0
    }
    const sep = sepOf(home)
    const root = home + sep + '.claude' + sep + 'projects'
    for (const folder of (await $.fs.list(root)).filter(entry => entry.kind === 'dir')) {
      const file = root + sep + folder.name + sep + id + '.jsonl'
      if (!(await $.fs.exists(file))) {
        continue
      }
      // The newest assistant row: the transcript is written in order, so it is the last one.
      const rows = String(await $.fs.read(file)).slice(-400000).split('\n').reverse()
      for (const row of rows) {
        const at = row.includes('"type":"assistant"') ? /"timestamp":"([^"]+)"/.exec(row)?.[1] : undefined
        const time = at === undefined ? NaN : Date.parse(at)
        if (Number.isFinite(time)) {
          return time
        }
      }
      return 0
    }
  } catch {
    // no transcript: the field stays empty until the next reply
  }
  return 0
}

async function cacheLeft($: Engine, id: string) {
  if (!cacheFrom.has(id)) {
    const stored = Number(await $.store.get('cache-from:' + id))
    cacheFrom.set(id, Number.isFinite(stored) && stored > 0 ? stored : await lastReplyAt($, id))
  }
  const left = (cacheFrom.get(id) ?? 0) + cfg.cacheMinutes * 60000 - (await $.clock.now())
  return left > 0 ? Math.ceil(left / 60000) : 0
}

// The cache and the context button are one drawing each, on a field the size of the app's buttons
// (H: 30 x 28, light theme): a thin frame, a grey fill, a small symbol, a red dot top right while
// their automatic (auto-renew, compact when idle) is on.
// Cache: the time still left fills the field from the bottom, an abstract hourglass; run out, the
// symbol turns pale with a small "zz" (the cache sleeps). The symbol: an ice lolly in hairlines that melts.
// While a reply runs the cache is being written anew: the field is full and the ice whole.
// Context: the context still free fills the field from the bottom (its top sinks as the chat grows);
// its letter (the mode) takes a colour once the context is this full (percent).
const C_FIELD_W = 30
const C_FIELD_H = 28
const C_FIELD_R = 6
const C_FIELD_GREY = '#e7e7e7'
const C_LETTER_GREY = '#5c5c5c'
const C_PALE_GREY = '#cfcfcf'
const C_ZZ_GREY = '#b5b5b5'
const C_DOT_RED = '#e5484d'
// The context field's fill once the context is this full (percent): pale red, yellow and blue after the
// app's own context ring (blue #257de0), grey below 25 %.
const CONTEXT_FILLS: readonly (readonly [number, string])[] = [[75, '#f6c4c5'], [50, '#f7e0a3'], [25, '#c3dbf6']]

function fieldOf(id: string, filled: number, symbol: string, isDot: boolean, fill = C_FIELD_GREY) {
  const w = C_FIELD_W
  const h = C_FIELD_H
  const share = Math.max(0, Math.min(1, filled))
  const top = (h * (1 - share)).toFixed(2)
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + w + ' ' + h + '">' +
    '<defs><clipPath id="' + id + '"><rect width="' + w + '" height="' + h + '" rx="' + C_FIELD_R + '"/></clipPath></defs>' +
    (share > 0 ? '<rect y="' + top + '" width="' + w + '" height="' + h + '" fill="' + fill + '" clip-path="url(#' + id + ')"/>' : '') +
    '<rect x="0.5" y="0.5" width="' + (w - 1) + '" height="' + (h - 1) + '" rx="' + (C_FIELD_R - 0.5) + '" fill="none" stroke="' +
    C_FIELD_GREY + '" stroke-width="1"/>' + symbol +
    (isDot ? '<circle cx="' + (w - 4.6) + '" cy="4.6" r="2.7" fill="' + C_DOT_RED + '" stroke="#fff" stroke-width="0.8"/>' : '') +
    '</svg>'
}

// The thumb, ⌾ and << on the same field as the others (30 x 28, frame only), their symbol drawn in
// hairlines on 24 x 24 and scaled into the middle, so every button of the band has one size.
const THUMB_PATH = THUMB.match(/ d="([^"]+)"/)?.[1] ?? ''
const PLAIN_ICONS = {
  yes: '<path d="' + THUMB_PATH + '"/>',
  advisor: '<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2.2"/>',
  back: '<path d="M11.5 7L6.5 12L11.5 17M17.5 7L12.5 12L17.5 17"/>',
} as const
function plainField(id: keyof typeof PLAIN_ICONS) {
  const scale = 0.8
  return fieldOf('plain-' + id, 0, '<g transform="translate(' + (C_FIELD_W / 2 - 12 * scale) + ' ' + (C_FIELD_H / 2 - 12 * scale) + ') scale(' + scale +
    ')" fill="none" stroke="' + C_LETTER_GREY + '" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">' + PLAIN_ICONS[id] + '</g>', false)
}

// The ice lolly's stages, hairlines on 24 x 24: whole, glaze running, sagging with a drop, a lump over a
// puddle, and only the puddle once the cache has run out.
const ICE_STICK = '<path d="M10.8 17.2V21.4A1.2 1.2 0 0 0 13.2 21.4V17.2"/>'
const ICE_GLINT = '<path d="M14.6 3.6A4.6 4.6 0 0 1 16.8 6.2M16.9 7V7.6"/>'
const ICE_BODY = '<path d="M6.6 16.2V8A5.4 5.4 0 0 1 17.4 8V16.2A1 1 0 0 1 16.4 17.2H7.6A1 1 0 0 1 6.6 16.2Z"/>'
const ICE_STAGES = [
  ICE_BODY + ICE_STICK + ICE_GLINT,
  ICE_BODY +
    '<path d="M6.6 10.4C7.2 11.3 8.3 11.2 8.8 10.5C9.4 9.6 10.3 9.6 10.8 10.3' +
    'C11.5 10.9 12 10.5 12.2 11V14.6A0.9 0.9 0 0 0 14 14.6V10.8C14.2 9.9 15 9.8 15.5 10.4C16 11 16.9 10.8 17.4 9.8"/>' +
    ICE_STICK + ICE_GLINT,
  '<path d="M7 16.2V12.4C7 10.6 8.2 9.6 9.4 10.2C10.4 10.7 10.9 9.4 12.2 9.3C13.8 9.2 14.6 10.4 15.4 10.6C16.4 10.9 17 11.8 17 13V16.2A1 1 0 0 1 16 17.2H8A1 1 0 0 1 7 16.2Z"/>' +
    '<path d="M17 13.4V15.4A0.8 0.8 0 0 0 18.6 15.4V14.8"/>' +
    '<path d="M18.9 18.6C18.4 19.4 18.6 20.2 19.3 20.2C20 20.2 20.2 19.4 19.7 18.6L19.3 17.9Z"/>' + ICE_STICK,
  '<path d="M8.4 17.6C7.9 16.2 8.6 14.8 9.8 15C10.4 14.1 11.8 13.9 12.6 14.6C13.6 14.1 15.2 14.6 15.4 15.8C16.2 16.2 16 17.6 15.4 17.6Z"/>' +
    '<path d="M10.8 17.6V20.6M13.2 17.6V20.6"/><path d="M13.2 18.4V19.4" stroke-width="1.1"/>' +
    '<ellipse cx="12" cy="21.6" rx="6.6" ry="1.5"/>',
  '<ellipse cx="12" cy="20.6" rx="8.2" ry="1.9"/>',
]
// The stage for the share of the cache time still left.
const iceStage = (left: number, isExpired: boolean) =>
  isExpired || left <= 0 ? 4 : left > 0.75 ? 0 : left > 0.5 ? 1 : left > 0.25 ? 2 : 3

function cacheField(minutes: number, isRenew: boolean, isExpired: boolean) {
  const x = isExpired ? 13 : 15
  const colour = isExpired ? C_PALE_GREY : C_LETTER_GREY
  const share = Math.max(0, Math.min(cfg.cacheMinutes, minutes)) / cfg.cacheMinutes
  // The ice lolly in hairlines, melting with the time left (drawn on 24 x 24, scaled in; centred on x).
  const symbol = '<g transform="translate(' + (x - 12.75) + ' 0.6) scale(1.0625)" fill="none" stroke="' + colour + '" stroke-width="0.72" ' +
    'stroke-linecap="round" stroke-linejoin="round">' + ICE_STAGES[iceStage(share, isExpired)] + '</g>' +
    (isExpired
      ? '<text x="' + (C_FIELD_W - 8.5) + '" y="9.5" font-family="Segoe UI, system-ui, sans-serif" font-style="italic" font-size="5.5" fill="' + C_ZZ_GREY + '">z</text>' +
        '<text x="' + (C_FIELD_W - 6) + '" y="6.2" font-family="Segoe UI, system-ui, sans-serif" font-style="italic" font-size="4" fill="' + C_PALE_GREY + '">z</text>'
      : '')
  // With the "zz" top right the dot would sit on it: it moves to the bottom right then.
  const svg = fieldOf('cachefield', share, symbol, isRenew && !isExpired)
  return isRenew && isExpired
    ? svg.replace('</svg>', '<circle cx="' + (C_FIELD_W - 4.6) + '" cy="' + (C_FIELD_H - 4.6) + '" r="2.7" fill="' + C_DOT_RED + '" stroke="#fff" stroke-width="0.8"/></svg>')
    : svg
}

// The context button's letter names its mode: ⤓ (compact), H (handover), ↗ (handover & new chat); L (handover, log & clear, hidden).
const CONTEXT_LETTERS: Record<ContextMode, string> = { compact: '⤓', handover: 'H', full: 'L', next: '↗' }
// Compact, handover and handover & new chat draw a symbol in thin lines instead of their letter (on 24 x 24,
// scaled into the field): a funnel, an open hand, and a sparkle with a small plus.
const CONTEXT_DRAWINGS: Partial<Record<ContextMode, string>> = {
  compact: '<path d="M4 4.5H20L14 12V18.5L10 20.5V12Z"/>',
  handover: '<path d="M7.6 21.4 C6.2 20.2 5.2 18.4 4.6 16.6 L2.7 12.9 A1.25 1.25 0 0 1 4.9 11.7 L6.7 14.3 V6.2 A1.2 1.2 0 0 1 9.1 6.2 V11.2 V4.4 ' +
    'A1.2 1.2 0 0 1 11.5 4.4 V11.2 V5.2 A1.2 1.2 0 0 1 13.9 5.2 V11.6 V7.6 A1.2 1.2 0 0 1 16.3 7.6 V14.8 C16.3 18.6 14.6 21.4 11.6 21.4 Z"/>',
  next: '<path d="M12 3C12.6 8.2 13.8 9.4 19 10C13.8 10.6 12.6 11.8 12 17C11.4 11.8 10.2 10.6 5 10C10.2 9.4 11.4 8.2 12 3Z"/><path d="M18.5 15.5V20.5M16 18H21"/>',
}
// The tokens in the context window, in thousands rounded down (114,342 shows as 114), small and grey under
// the symbol; the symbol moves up and shrinks to make room.
const C_TOKENS_GREY = '#7a7a7a'
function contextField(contextPercent: number, isIdle: boolean, mode: ContextMode, tokens?: number) {
  const fill = CONTEXT_FILLS.find(([least]) => contextPercent >= least)?.[1] ?? C_FIELD_GREY
  const drawing = CONTEXT_DRAWINGS[mode]
  const hasTokens = tokens !== undefined && tokens > 0
  const scale = hasTokens ? 0.62 : 0.8
  const top = hasTokens ? 1.6 : C_FIELD_H / 2 - 10
  const symbol = (drawing !== undefined
    ? '<g transform="translate(' + (C_FIELD_W / 2 - 12 * scale) + ' ' + top + ') scale(' + scale + ')" fill="none" stroke="' + C_LETTER_GREY +
      '" stroke-width="' + (hasTokens ? 1.3 : 1.1) + '" stroke-linecap="round" stroke-linejoin="round">' + drawing + '</g>'
    : '<text x="' + (C_FIELD_W / 2) + '" y="' + (C_FIELD_H / 2) + '" text-anchor="middle" dominant-baseline="central" ' +
      'font-family="Segoe UI, system-ui, -apple-system, sans-serif" font-size="14" fill="' + C_LETTER_GREY + '">' + CONTEXT_LETTERS[mode] + '</text>') +
    (hasTokens
      ? '<text x="' + (C_FIELD_W / 2) + '" y="' + (C_FIELD_H - 2.2) + '" text-anchor="middle" font-family="Segoe UI, system-ui, -apple-system, sans-serif" ' +
        'font-size="7.5" fill="' + C_TOKENS_GREY + '">' + Math.floor(tokens / 1000) + '</text>'
      : '')
  return fieldOf('contextfield', 1 - contextPercent / 100, symbol, isIdle, fill)
}

// GPU field (render queue, C:\Users\user\.claude\tools\render_queue\rq.py on 127.0.0.1:8792): the GPU load
// fills the field from the bottom (full = full load), grey to red; a heat symbol on top (three waves over a
// line) whose waves flicker (mirror with every poll) from 90 % load, below the queue's length (running and
// waiting) as small as the context field's tokens, a pause mark before it while the queue is paused. A click opens the
// queue pane of the render-queue mod (/render-queue), a right click pauses or resumes the queue.
const RQ_BASE = 'http://127.0.0.1:8792'
type GpuState = { online: boolean; util: number; vramFree: number; running: string; elapsed: number; waiting: number; paused: boolean }
let gpu: GpuState = { online: false, util: 0, vramFree: 0, running: '', elapsed: 0, waiting: 0, paused: false }
let gpuKey = ''
// The field shows once the queue has answered in this session: without a render queue there is none.
let gpuSeen = false
let gpuPhase = 1
const GPU_FILLS: readonly (readonly [number, string])[] = [[90, '#f08a8d'], [70, '#f6b0a2'], [45, '#f7d9a3'], [20, '#d9d9d9']]
async function pollGpu($: Engine) {
  let next: GpuState
  try {
    const r = await $.http.fetch(RQ_BASE + '/status')
    const d = JSON.parse(r.text)
    const jobs = (d.jobs ?? []) as { state: string; name: string; elapsed?: number }[]
    const run = jobs.find(j => j.state === 'running')
    next = { online: true, util: Number(d.gpu?.util ?? 0), vramFree: Number(d.gpu?.free_gb ?? 0), running: run?.name ?? '',
      elapsed: run?.elapsed ?? 0, waiting: jobs.filter(j => j.state !== 'running').length, paused: !!d.paused }
  } catch {
    next = { ...gpu, online: false }
  }
  gpu = next
  if (next.online && !gpuSeen) {
    gpuSeen = true
    $.ui.invalidate('ui.render')
  }
  if (next.online && next.util >= 90) gpuPhase = -gpuPhase
  const key = [next.online, Math.round(next.util / 5), next.running, next.waiting, next.paused, gpuPhase].join('|')
  if (key !== gpuKey) {
    gpuKey = key
    $.ui.invalidate('ui.render')
  }
}
// The other chats that wait for the user (2026-12-09): list_sessions every 4 s, shown as a row above the
// band; a click opens the chat by its claude:// link. Redrawn only on a change (see the grey box).
type Chat = { id: string; title: string; state: string; link: string }
let chats: Chat[] = []
let chatsWorking = 0
let chatsKey = ''
const CHAT_IDLE_HOURS = 3
const CHAT_ORDER = ['needs_input', 'failed', 'unread', 'idle']
const CHAT_COLOURS: Record<string, string> = { needs_input: '#e5484d', failed: '#e5484d', unread: '#f5821f', idle: '#9a9a9a' }
const CHAT_MARKS: Record<string, string> = { needs_input: '●', failed: '✗', unread: '●', idle: '○' }
const CHAT_TIPS: Record<string, string> = { needs_input: 'wartet auf Eingabe', failed: 'Fehler', unread: 'fertig, ungelesen', idle: 'fertig' }
const CHAT_TITLE_MAX = 30

async function pollChats($: Engine) {
  let rows: any[]
  try {
    rows = JSON.parse(textOf(await $.mcp.call(SESSIONS, 'list_sessions', { limit: 40 })))
    if (!Array.isArray(rows)) return
  } catch {
    return
  }
  const now = Date.now()
  const shown = rows
    .filter(r => r.live && !r.isArchived && !r.sideChat && CHAT_ORDER.includes(r.state) &&
      (r.state !== 'idle' || now - Date.parse(r.lastActivityAt ?? '') < CHAT_IDLE_HOURS * 3600000))
    .sort((a, b) => CHAT_ORDER.indexOf(a.state) - CHAT_ORDER.indexOf(b.state))
    .map(r => ({ id: String(r.sessionId), title: String(r.title ?? 'Chat'), state: String(r.state), link: String(r.link ?? '') }))
  const working = rows.filter(r => r.live && r.state === 'working').length
  const key = JSON.stringify([shown, working])
  if (key !== chatsKey) {
    chatsKey = key
    chats = shown
    chatsWorking = working
    $.ui.invalidate('ui.render')
  }
}

async function openChat($: Engine, chat: Chat) {
  if (chat.link === '') {
    $.ui.toast('Kein Link für "' + chat.title + '", bitte in der Sidebar öffnen.')
    return
  }
  const ran = await $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
    "Start-Process '" + chat.link.replace(/'/g, "''") + "'"], { timeoutMs: 15000 })
  await log($, 'open chat ' + chat.id + ': exit ' + ran.exitCode + ' ' + ran.stderr.trim().slice(0, 200))
}

// The waiting chats as small tabs, rounded at the top, that rise slowly from behind the band
// (like whack-a-mole in slow motion), each in the colour of its urgency (2026-12-09). The tab is
// an SVG with a one-time SMIL rise; after the rise it is drawn still, so a redraw does not replay it.
const TAB_H = 12
const TAB_FONT = 7.5
const TAB_RISE_S = 1.8
const TAB_STAGGER_S = 0.25
// Only a chat that waits for an answer is red and named; the rest are pale stubs that peek out a little
// and pop up with their name while the pointer is over them (2026-12-09, the full tabs drew too much eye).
const TAB_FILLS: Record<string, [string, string]> = {
  needs_input: ['#e5484d', '#ffffff'], failed: ['#b4232a', '#ffffff'], unread: ['#efc9a6', '#7a4a1e'],
  idle: ['#dedede', '#5c5c5c'], working: ['#ececec', '#8a8a8a'],
}
const TAB_STUB_W = 16
const TAB_STUB_H = 10
// The corner radius at the top (round looked best, 2026-12-09).
const TAB_R = 3
const isLoud = (state: string) => state === 'needs_input' || state === 'failed'
let chatHovered: string | undefined
const tabSince = new Map<string, number>()
const xmlText = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const tabWidth = (text: string) => text === '' ? TAB_STUB_W : Math.ceil(text.length * TAB_FONT * 0.56) + 10

function tabSource(key: string, text: string, state: string, order: number, now: number, h: number) { // h: height, no JSX here
  const [fill, ink] = TAB_FILLS[state] ?? ['#d9d9d9', '#5c5c5c']
  const w = tabWidth(text)
  const since = tabSince.get(key) ?? now
  if (!tabSince.has(key)) tabSince.set(key, now)
  const delay = order * TAB_STAGGER_S
  const isRising = now - since < (TAB_RISE_S + delay) * 1000 + 500
  const rise = isRising
    ? '<animateTransform attributeName="transform" type="translate" from="0 ' + (h + 1) + '" to="0 0" begin="' + delay +
      's" dur="' + TAB_RISE_S + 's" fill="freeze" calcMode="spline" keyTimes="0;1" keySplines="0.15 0.7 0.25 1"/>'
    : ''
  const start = isRising ? ' transform="translate(0 ' + (h + 1) + ')"' : ''
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '">' +
    '<g' + start + '>' + rise +
    '<path d="M0 ' + h + 'V' + TAB_R + 'Q0 0 ' + TAB_R + ' 0H' + (w - TAB_R) + 'Q' + w + ' 0 ' + w + ' ' + TAB_R + 'V' + h + 'Z" fill="' + fill + '"/>' +
    (text === '' ? '' : '<text x="' + w / 2 + '" y="' + (h - 3.1) + '" text-anchor="middle" font-family="Segoe UI, system-ui, sans-serif" font-size="' +
    TAB_FONT + '" fill="' + ink + '">' + xmlText(text) + '</text>') + '</g></svg>'
}

function chatRow($: Engine, ui: any, columns: number) {
  const { Box, Button, Text, Svg, Client } = ui
  if (chats.length === 0 && chatsWorking === 0) return null
  const short = (t: string) => t.length > CHAT_TITLE_MAX ? t.slice(0, CHAT_TITLE_MAX - 1) + '…' : t
  const now = Date.now()
  // Forget tabs that are gone, so a chat that comes back rises again.
  const live = new Set(chats.map(chat => chat.id + '|' + chat.state))
  for (const key of [...tabSince.keys()]) {
    if (key !== 'working' && !live.has(key)) tabSince.delete(key)
  }
  if (chatsWorking === 0) tabSince.delete('working')
  if (Svg === undefined || Client === undefined) {
    return (
      <Box key="chat-row" justifyContent="flex-end" alignItems="center" gap="sm">
        {chats.map(chat => (
          <Button key={'chat-' + chat.id} plain onPress={() => {
            $.clock.after(0, () => void openChat($, chat))
          }}>
            <Text color={CHAT_COLOURS[chat.state]}>{CHAT_MARKS[chat.state]} </Text>
            <Text dimColor={chat.state === 'idle'}>{short(chat.title)}</Text>
          </Button>
        ))}
        {chatsWorking > 0 && <Text key="chat-working" dimColor>· {chatsWorking} arbeiten</Text>}
      </Box>
    )
  }
  const workingText = chatsWorking + ' arbeiten'
  const shownText = (region: string, text: string, state: string) => isLoud(state) || chatHovered === region ? text : ''
  let room = columns * COLUMN_PIXELS - 24 - (chatsWorking > 0 ? TAB_STUB_W + 4 : 0)
  const fit: Chat[] = []
  for (const chat of chats) {
    room -= tabWidth(shownText(CHAT_REGION + chat.id, short(chat.title), chat.state)) + 4
    if (room < 0 && fit.length > 0) break
    fit.push(chat)
  }
  const rest = chats.length - fit.length
  const tab = (key: string, title: string, state: string, order: number, region?: string) => {
    const text = region === undefined ? title : shownText(region, title, state)
    // Not `h`: that is the JSX factory here.
    const tall = text === '' ? TAB_STUB_H : TAB_H
    return (
    <Box key={'tab-' + key} position="relative" flexShrink={0} marginLeft="xs">
      <Svg key={'tab-look-' + key} source={tabSource(key, text, state, order, now, tall)} alt={title} width={tabWidth(text)} height={tall} />
      {region !== undefined && (
        <Box key={'tab-over-' + key} position="absolute" top={0} left={0} right={0} bottom={0}>
          <Client key={'tab-hit-' + key} module="./hit.tsx" props={{ path: region, label: ' ' }} width="100%" height="100%" />
        </Box>
      )}
    </Box>
    )
  }
  return (
    <Box key="chat-row" justifyContent="flex-end" alignItems="flex-end" marginRight="sm" marginBottom="sm">
      {/* A clear strut as tall as a named tab, so the row keeps its height when a stub pops up (no fixed
          height on the Box: that blew the band up to a grey box once). */}
      <Svg key="tab-strut" source={'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="' + TAB_H + '"/>'} alt="" width={1} height={TAB_H} />
      {fit.map((chat, i) => tab(chat.id + '|' + chat.state, short(chat.title), chat.state, i, CHAT_REGION + chat.id))}
      {rest > 0 && tab('rest', '+' + rest, 'idle', fit.length)}
      {chatsWorking > 0 && tab('working', workingText, 'working', fit.length + 1, CHAT_REGION + 'working')}
    </Box>
  )
}
const CHAT_REGION = 'chat:'

async function gpuPost($: Engine, path: string) {
  try {
    await $.http.fetch(RQ_BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  } catch {
    $.ui.toast('Render-Queue nicht erreichbar')
  }
  await pollGpu($)
}
// The symbol: three waves over a line in hairlines; phase -1 mirrors the waves (the flicker).
const gpuWave = (x: number, f: number) => '<path d="M' + x + ' 16C' + (x - 1.5 * f) + ' 14.2 ' + (x - 1.5 * f) + ' 12.6 ' + x + ' 10.8C' +
  (x + 1.5 * f) + ' 9 ' + (x + 1.5 * f) + ' 7.4 ' + x + ' 5.6"/>'
const gpuHeat = (f: number) => gpuWave(8, f) + gpuWave(12, f) + gpuWave(16, f) + '<path d="M5 19.5H19"/>'
function gpuField() {
  const share = gpu.online ? gpu.util / 100 : 0
  const fill = GPU_FILLS.find(([least]) => gpu.util >= least)?.[1] ?? C_FIELD_GREY
  const colour = gpu.online ? C_LETTER_GREY : C_PALE_GREY
  const font = 'font-family="Segoe UI, system-ui, -apple-system, sans-serif" text-anchor="middle"'
  // The queue's length (running and waiting), small and grey under the symbol like the context field's tokens.
  const length = (gpu.running ? 1 : 0) + gpu.waiting
  const queue = !gpu.online ? '–' : (gpu.paused ? '⏸' : '') + (length ? String(length) : '')
  // With a mark below, the symbol moves up and shrinks to make room (as the context field's symbol does).
  const scale = queue ? 0.62 : 0.8
  const top = queue ? 1.6 : C_FIELD_H / 2 - 12 * scale
  const symbol = '<g transform="translate(' + (C_FIELD_W / 2 - 12 * scale) + ' ' + top + ') scale(' + scale + ')" fill="none" stroke="' + colour +
    '" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">' + gpuHeat(gpuPhase) + '</g>' +
    (queue ? '<text x="' + (C_FIELD_W / 2) + '" y="' + (C_FIELD_H - 2.2) + '" ' + font + ' font-size="7.5" fill="' + C_TOKENS_GREY + '">' + queue + '</text>' : '')
  return fieldOf('gpufield', share, symbol, false, fill)
}

let minutesShown = 0
let isExpiredShown = false
// How full the context is (percent) per chat, read after each reply and the first time a chat shows.
const contextOf = new Map<string, number>()
// The tokens in the context window per chat, read with the percent.
const tokensOf = new Map<string, number>()
async function readContext($: Engine, id: string) {
  try {
    const { context } = await $.session.usage()
    const percent = context.percent ?? (context.tokens === undefined ? 0 : Math.round(100 * context.tokens / context.window))
    const tokens = context.tokens ?? (context.percent === undefined ? 0 : Math.round(context.percent * context.window / 100))
    if (contextOf.get(id) !== percent || Math.floor((tokensOf.get(id) ?? 0) / 1000) !== Math.floor(tokens / 1000)) {
      contextOf.set(id, percent)
      tokensOf.set(id, tokens)
      $.ui.invalidate('ui.render')
    }
  } catch {
    // no figures: a full field
  }
}

// Both waits stop when a turn starts and start again when one ends (or another chat shows).
function stopIdle() {
  idleTimer?.cancel()
  idleTimer = undefined
  renewTimer?.cancel()
  renewTimer = undefined
}

function startIdle($: Engine) {
  stopIdle()
  if (isAutoRenew) {
    void startRenew($)
  }
  if (!isIdleCompact) {
    return
  }
  idleTimer = $.clock.after(cfg.idleMinutes * 60 * 1000, async () => {
    idleTimer = undefined
    if (!isIdleCompact || isTurnRunning || isRunning) {
      return
    }
    try {
      const { context } = await $.session.usage()
      const percent = context.percent ?? (context.tokens === undefined ? 0 : Math.round(100 * context.tokens / context.window))
      await log($, 'idle check: context ' + percent + '%')
      if (percent >= cfg.idlePercent) {
        await compact($)
      }
    } catch (error) {
      await log($, 'idle compact error: ' + String(error))
    }
  }) as { cancel: () => void }
}

// Auto-renew: renewLead minutes before the cache's time (from the end of the last reply) is up, a
// short message as the plugin's own keeps the cache alive. Only in the chat it was set for.
async function startRenew($: Engine) {
  const id = await $.session.id()
  await cacheLeft($, id)
  const from = cacheFrom.get(id) ?? 0
  if (from <= 0 || !isAutoRenew || isTurnRunning) {
    return
  }
  if (renewCount >= cfg.renewMax) {
    await log($, 'auto-renew: ' + renewCount + ' in a row, stopped')
    return
  }
  const wait = from + Math.max(1, cfg.cacheMinutes - cfg.renewLead) * 60000 - (await $.clock.now())
  if (wait <= 0) {
    // The cache is gone already (or about to be): renewing would write it anew.
    return
  }
  renewTimer?.cancel()
  renewTimer = $.clock.after(wait, async () => {
    renewTimer = undefined
    if (!isAutoRenew || isTurnRunning || isRunning || (await $.session.id()) !== id) {
      return
    }
    renewCount++
    isRenewSent = true
    await log($, 'auto-renew ' + renewCount + '/' + cfg.renewMax)
    try {
      await $.prompt.submit({ text: RENEW_TEXT })
    } catch (error) {
      isRenewSent = false
      await log($, 'auto-renew error: ' + String(error))
    }
  }) as { cancel: () => void }
}

// The cache button's click: the keep-alive at once (it counts as the person's, so the run starts over).
async function renewNow($: Engine) {
  if (isTurnRunning || isRunning) {
    return
  }
  try {
    await $.prompt.submit({ text: RENEW_TEXT })
  } catch (error) {
    $.ui.toast('Renew ging nicht: ' + String(error).slice(0, 200))
  }
}

async function toggleAutoRenew($: Engine) {
  isAutoRenew = !isAutoRenew
  renewCount = 0
  await $.store.set('auto-renew:' + (await $.session.id()), isAutoRenew)
  await log($, 'auto-renew: ' + isAutoRenew)
  if (!isTurnRunning) {
    startIdle($)
  }
  $.ui.invalidate('ui.render')
}

async function toggleIdleCompact($: Engine) {
  isIdleCompact = !isIdleCompact
  await $.store.set('idle-compact:' + (await $.session.id()), isIdleCompact)
  await log($, 'compact when idle: ' + isIdleCompact)
  if (!isTurnRunning) {
    startIdle($)
  }
  $.ui.invalidate('ui.render')
}

async function pickContextMode($: Engine, mode: ContextMode) {
  isContextMenu = false
  contextMode = mode
  await $.store.set('context-mode', mode)
  $.ui.invalidate('ui.render')
}

async function sayYes($: Engine) {
  try {
    await $.prompt.submit({ text: yesText(), asUser: true })
  } catch (error) {
    $.ui.toast('Senden ging nicht: ' + String(error).slice(0, 200))
  }
}

// The thumb's right click: a list of answers above the thumb, to tick several; Send puts them into the
// chat as one message. An answer has a short name (what the list shows) and a text (what is sent, of
// several lines if need be); with no text the name is sent, with no name the text's first line shows.
// The list is the settings' answers, else these defaults (the first is the thumb's own text).
const MORE_ANSWERS: Partial<Record<Language, string[]>> = {
  en: ['No, thanks', 'Go on', 'Show me first', 'Do it step by step'],
  de: ['Nein, danke', 'Weiter', 'Zeig es mir erst', 'Mach es Schritt für Schritt'],
}
type Answer = { name: string; text: string }
const answerList = (): Answer[] =>
  settings.answerItems.length > 0
    ? settings.answerItems
    : [yesText(), ...(MORE_ANSWERS[cfg.language] ?? MORE_ANSWERS.en ?? [])].map(text => ({ name: text, text: '' }))
const answerShown = (one: Answer) => {
  const text = one.name.trim() || one.text.trim().split('\n')[0] || ''
  return text.length > 60 ? text.slice(0, 59) + '…' : text
}
const answerSent = (one: Answer) => one.text.trim() || one.name.trim()
// An answer longer than this, or of several lines, gets a short name for the list.
const NAME_FROM = 40
const isLongAnswer = (text: string) => text.length > NAME_FROM || text.includes('\n')
// What the settings pane holds while it is typed (not yet saved), per answer; saves clear them.
const draftText = new Map<number, string>()
const draftName = new Map<number, string>()
let draftRound = 0
// The long answers whose text is unfolded in the settings pane.
const openedAnswers = new Set<number>()
// The list as the pane shows it: the saved answers with what is typed over them.
const currentList = (): Answer[] => answerList().map((at, i) => ({
  name: draftName.get(i) ?? at.name,
  text: draftText.get(i) ?? (at.text.trim() || at.name.trim()),
}))
// The settings keep every typed change after a short pause, with no button: quietly, so the pane
// is not drawn anew under the typing.
let answerTimer: { cancel: () => void } | undefined
async function commitAnswers($: Engine) {
  answerTimer?.cancel()
  answerTimer = undefined
  const list = currentList().map(one => {
    const text = one.text.trim() || one.name.trim()
    return { name: isLongAnswer(text) ? one.name.trim() : '', text }
  })
  draftText.clear()
  draftName.clear()
  settings = { ...settings, answerItems: list }
  await $.store.set('settings', settings)
}
function answersSoon($: Engine) {
  answerTimer?.cancel()
  answerTimer = $.clock.after(700, () => void commitAnswers($))
}
let isAnswering = false
let newAnswer = { name: '', text: '' }
let pickedAnswers = new Set<number>()
// The answers the settings pane edited: an empty one is dropped.
async function saveAnswers($: Engine, list: Answer[]) {
  // A name only belongs to a long answer; a short one is its own name. An old answer of a name alone is its text now.
  const clean = list
    .map(one => {
      const text = one.text.trim() || one.name.trim()
      return { name: isLongAnswer(text) ? one.name.trim() : '', text }
    })
    .filter(one => one.text !== '')
  draftText.clear()
  draftName.clear()
  openedAnswers.clear()
  draftRound++
  await saveSettings($, { answerItems: clean })
}
async function addAnswer($: Engine) {
  const one = { ...newAnswer }
  newAnswer = { name: '', text: '' }
  if (one.text.trim() === '') {
    return
  }
  await saveAnswers($, [...currentList(), one])
}
async function openAnswers($: Engine) {
  await loadSettings($)
  isAnswering = !isAnswering
  isPicking = false
  isContextMenu = false
  pickedAnswers = new Set()
  $.ui.invalidate('ui.render')
}
async function sendAnswers($: Engine) {
  const texts = answerList().filter((_, i) => pickedAnswers.has(i)).map(answerSent)
  if (texts.length === 0) {
    $.ui.toast('Tick an answer first.')
    return
  }
  isAnswering = false
  $.ui.invalidate('ui.render')
  try {
    await $.prompt.submit({ text: texts.join(texts.some(text => text.includes('\n')) ? '\n\n' : '\n'), asUser: true })
  } catch (error) {
    $.ui.toast('Senden ging nicht: ' + String(error).slice(0, 200))
  }
}

// The Translate button of the thumb tab: the thumb's text and every answer (name and text) go to a small
// model in one call and come back in the chosen language; the words that are not text stay as they are.
let isTranslating = false
async function translateAnswers($: Engine) {
  if (isTranslating) {
    return
  }
  const language = settings.language
  const own = settings.thumbTexts[language]?.trim()
  const other = Object.values(settings.thumbTexts).find(text => (text ?? '').trim() !== '')
  const source = {
    thumb: own || other?.trim() || YES.en,
    answers: answerList().map(one => ({ name: one.name, text: one.text })),
  }
  isTranslating = true
  $.ui.invalidate('ui.render')
  try {
    const reply = await $.model.complete({
      model: 'haiku',
      maxTokens: 4000,
      prompt: 'Translate every string value of this JSON into ' + LANGUAGE_NAMES[language] + ' (' + language + '). ' +
        'Keep the structure, the keys, the order, the line breaks and any code, paths, names and numbers as they are; empty strings stay empty. ' +
        'Reply with the JSON only.\n\n' + JSON.stringify(source),
    })
    if (!reply.isAnswered) {
      $.ui.toast('Translate ging nicht: ' + String((reply as any).reason ?? 'no answer'))
      return
    }
    const found = /\{[\s\S]*\}/.exec(reply.text)
    const done = found === null ? undefined : JSON.parse(found[0])
    if (typeof done?.thumb !== 'string' || !Array.isArray(done?.answers) || done.answers.length !== source.answers.length) {
      $.ui.toast('Translate: the answer did not fit, nothing changed.')
      return
    }
    await saveSettings($, {
      thumbTexts: { ...settings.thumbTexts, [language]: done.thumb.trim() },
      answerItems: done.answers.map((one: any) => ({ name: String(one?.name ?? ''), text: String(one?.text ?? '') })),
    })
    $.ui.toast('Translated into ' + LANGUAGE_NAMES[language] + '.')
  } catch (error) {
    $.ui.toast('Translate ging nicht: ' + String(error).slice(0, 150))
  } finally {
    isTranslating = false
    $.ui.invalidate('ui.render')
  }
}

// The idle or cache figures changed in the settings: running waits start over with them.
function idleChanged($: Engine) {
  if (idleTimer !== undefined || renewTimer !== undefined) {
    startIdle($)
  }
}

// The custom button: a field like the cache's with a symbol in hairlines (as thin as the ice lolly's),
// picked in the settings. An orange dot while it starts something.
const CUSTOM_ICONS = {
  arrows: '<path d="M8 11H21.5M18.5 8L21.5 11L18.5 14"/><path d="M22 17H8.5M11.5 14L8.5 17L11.5 20"/>',
  wind: '<path d="M6 12.4C9.5 10.4 12.5 10.9 15.5 12.1C18.5 13.3 21 12.7 21 10.1C21 8.1 18.4 7.7 18.2 9.5"/>' +
    '<path d="M6 15.4C10 13.5 14 13.9 17.5 15.1C20.5 16.1 24 15.5 24 13.1C24 11.3 21.6 10.9 21.2 12.7"/>' +
    '<path d="M6 18.4C9.5 16.7 13 16.7 16 17.7C18.4 18.5 18.8 21.3 17 21.7C15.4 22 14.8 20.3 15.6 19.5"/>',
  leaf: '<path d="M15 23.5V9"/><path d="M15 9C13.7 7.5 13.7 5.4 15 3.9C16.3 5.4 16.3 7.5 15 9Z"/>' +
    [12.6, 16.2, 19.8].map(y => '<path d="M15 ' + y + 'C12.9 ' + y + ' 11.1 ' + (y - 1.4) + ' 10.8 ' + (y - 3.4) + 'C12.9 ' + (y - 3.4) + ' 14.6 ' + (y - 2) + ' 15 ' + y + 'Z"/>' +
      '<path d="M15 ' + y + 'C17.1 ' + y + ' 18.9 ' + (y - 1.4) + ' 19.2 ' + (y - 3.4) + 'C17.1 ' + (y - 3.4) + ' 15.4 ' + (y - 2) + ' 15 ' + y + 'Z"/>').join(''),
  power: '<path d="M11.44 9.92A6.2 6.2 0 1 0 18.56 9.92"/><path d="M15 6.8V14"/>',
  play: '<path d="M11.4 8.3C11.4 7.3 12.4 6.8 13.2 7.3L21.2 12.7C22 13.2 22 14.8 21.2 15.3L13.2 20.7C12.4 21.2 11.4 20.7 11.4 19.7Z"/>',
} as const
type CustomIcon = keyof typeof CUSTOM_ICONS
const CUSTOM_ICON_NAMES: Record<CustomIcon, string> = { arrows: 'Arrows', wind: 'Wind', leaf: 'Sprig', power: 'Power', play: 'Play' }
const CUSTOM_ICON_LIST = Object.keys(CUSTOM_ICONS) as CustomIcon[]
function customField(icon: CustomIcon, isStarting: boolean) {
  const symbol = '<g fill="none" stroke="' + C_LETTER_GREY + '" stroke-width="0.77" stroke-linecap="round" stroke-linejoin="round">' +
    (CUSTOM_ICONS[icon] ?? CUSTOM_ICONS.play) + '</g>'
  return fieldOf('customfield', 0, symbol, false).replace('</svg>',
    isStarting ? '<circle cx="' + (C_FIELD_W - 4.6) + '" cy="4.6" r="2.7" fill="#f08c00" stroke="#fff" stroke-width="0.8"/></svg>' : '</svg>')
}
const customIcon = (): CustomIcon => (CUSTOM_ICON_LIST.includes(settings.customIcon) ? settings.customIcon : 'play')

// A click on the custom button: when "Opens" is a web address that does not answer and "Starts" is
// set, it starts that first (hidden, not a child of this call) and waits for the address; then it
// opens the address, file or folder. Nothing set: the settings.
let isCustomStarting = false
const CUSTOM_WAIT_MS = 40000
const pause = ($: Engine, ms: number) => new Promise<void>(done => { $.clock.after(ms, () => done()) })
async function answers($: Engine, url: string) {
  try {
    const response = await $.http.fetch(url)
    return response.status > 0
  } catch {
    return false
  }
}
async function startDetached($: Engine, line: string) {
  const bare = line.replace(/^"(.*)"$/, '$1')
  if (platform === 'windows') {
    const quote = (text: string) => "'" + text.replace(/'/g, "''") + "'"
    const isFile = !bare.includes('"') && (await $.fs.exists(bare))
    const script = isFile
      ? 'Start-Process -FilePath ' + quote(bare) + ' -WindowStyle Hidden'
      : 'Start-Process -FilePath cmd.exe -ArgumentList ' + quote('/c ' + line) + ' -WindowStyle Hidden'
    return $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 15000 })
  }
  return $.process.run(['sh', '-c', 'nohup sh -c "$0" >/dev/null 2>&1 &', line], { timeoutMs: 15000 })
}
// Windows: shows the page in Chrome. A tab that already shows it (found by the page's title) is selected
// and its window brought forward; else a new tab, moved to the top of the tab list (below pinned tabs).
// Without Chrome, Start-Process hands the URL to the default browser.
const OPEN_CHROME_PS1 = "param([string]$Url)\n# Shows $Url in Chrome: a tab that already shows the page (by its title) is selected and its window\n# brought to the front; otherwise Chrome opens it in a new tab, which then moves to the first place.\n$ErrorActionPreference = 'Stop'\nAdd-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms\nAdd-Type @'\nusing System; using System.Runtime.InteropServices;\npublic static class BbWin {\n  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h);\n  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int c);\n  [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr h);\n  [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();\n  [DllImport(\"user32.dll\")] public static extern void keybd_event(byte b, byte s, uint f, UIntPtr e);\n}\n'@\n$A = [System.Windows.Automation.AutomationElement]\n$T = [System.Windows.Automation.TreeScope]\n$C = [System.Windows.Automation.ControlType]\n\nfunction Get-Chrome {\n  foreach ($p in @(\"$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe\", \"${env:ProgramFiles(x86)}\\Google\\Chrome\\Application\\chrome.exe\", \"$env:LOCALAPPDATA\\Google\\Chrome\\Application\\chrome.exe\")) {\n    if (Test-Path $p) { return $p }\n  }\n  return 'chrome.exe'\n}\nfunction Show-Front([IntPtr]$h) {\n  if ([BbWin]::IsIconic($h)) { [void][BbWin]::ShowWindow($h, 9) }\n  # An Alt tap lets this process hand the foreground over.\n  [BbWin]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)\n  [BbWin]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)\n  [void][BbWin]::SetForegroundWindow($h)\n}\nfunction Get-ChromeWindows {\n  $cond = New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, 'Chrome_WidgetWin_1')\n  $A::RootElement.FindAll($T::Children, $cond) | Where-Object {\n    try { (Get-Process -Id $_.Current.ProcessId).ProcessName -eq 'chrome' } catch { $false }\n  }\n}\nfunction Get-Tabs($win) {\n  $cond = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $C::TabItem)\n  $win.FindAll($T::Descendants, $cond)\n}\n\n# The page's title, and the titles of the pages it links to on the same server (the overview's\n# /gallery is \"Highway Generations\"): a tab on any of them counts as the overview.\nfunction Get-Title([string]$u) {\n  try {\n    $c = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 $u).Content\n    if ($c -match '<title>([^<]+)</title>') { return [System.Net.WebUtility]::HtmlDecode($Matches[1]).Trim() }\n  } catch {}\n  return ''\n}\n$title = ''\n$titles = @()\ntry {\n  $page = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 $Url\n  if ($page.Content -match '<title>([^<]+)</title>') { $title = [System.Net.WebUtility]::HtmlDecode($Matches[1]).Trim(); $titles += $title }\n  $origin = ([Uri]$Url).GetLeftPart([UriPartial]::Authority)\n  $links = [regex]::Matches($page.Content, 'href=\"(/[^\"#]+)\"') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique -First 8\n  foreach ($l in $links) { $linked = Get-Title ($origin + $l); if ($linked -ne '' -and $titles -notcontains $linked) { $titles += $linked } }\n} catch {}\n\nif ($titles.Count -gt 0) {\n  foreach ($win in Get-ChromeWindows) {\n    foreach ($tab in Get-Tabs $win) {\n      $name = $tab.Current.Name\n      if (@($titles | Where-Object { $name.StartsWith($_) }).Count -gt 0) {\n        try { $tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() } catch {\n          try { $tab.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern).DoDefaultAction() } catch {}\n        }\n        Show-Front ([IntPtr]$win.Current.NativeWindowHandle)\n        'focused'\n        exit 0\n      }\n    }\n  }\n}\n\n# Not open yet: a new tab (Chrome opens a window when none is open), then to the front of the tab strip.\nStart-Process -FilePath (Get-Chrome) -ArgumentList $Url\n$until = (Get-Date).AddSeconds(10)\n$win = $null\nwhile ((Get-Date) -lt $until) {\n  Start-Sleep -Milliseconds 300\n  foreach ($w in Get-ChromeWindows) {\n    $tabs = @(Get-Tabs $w)\n    $hit = $tabs | Where-Object { $title -ne '' -and $_.Current.Name.StartsWith($title) } | Select-Object -First 1\n    if ($hit) { $win = $w; $count = $tabs.Count; break }\n  }\n  if ($win) { break }\n}\nif (-not $win) { 'opened'; exit 0 }\n$h = [IntPtr]$win.Current.NativeWindowHandle\nShow-Front $h\nStart-Sleep -Milliseconds 300\nif ([BbWin]::GetForegroundWindow() -eq $h -and $count -gt 1) {\n  # Ctrl+Shift+PgUp moves the active tab one place towards the start (it stops below pinned tabs).\n  # One at a time: sent in one go, Chrome drops some.\n  try {\n    for ($i = 1; $i -lt $count; $i++) {\n      [System.Windows.Forms.SendKeys]::SendWait('^+{PGUP}')\n      Start-Sleep -Milliseconds 40\n    }\n  } catch {}\n}\n'opened'\n"
async function openInChrome($: Engine, url: string) {
  const temp = (await $.env.get('TEMP')) ?? 'C:\\Windows\\Temp'
  const script = temp + '\\bright-buttons-open-chrome.ps1'
  await $.fs.write(script, OPEN_CHROME_PS1)
  const ran = await $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Url', url], { timeoutMs: 30000 })
  await log($, 'open chrome: exit ' + ran.exitCode + ' ' + (ran.stdout + ran.stderr).trim().slice(0, 200))
  if (ran.exitCode !== 0) {
    await $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', "Start-Process '" + url.replace(/'/g, "''") + "'"], { timeoutMs: 15000 })
  }
}

async function runCustom($: Engine) {
  const target = settings.customOpen.trim()
  const start = settings.customStart.trim()
  if (target === '' && start === '') {
    await openSettings($)
    return
  }
  if (isCustomStarting) {
    return
  }
  await resolvePlatform($)
  const isUrl = /^https?:\/\//i.test(target)
  if (start !== '' && !(isUrl && (await answers($, target)))) {
    isCustomStarting = true
    $.ui.invalidate('ui.render')
    try {
      const ran = await startDetached($, start)
      await log($, 'custom start: exit ' + ran.exitCode + ' ' + ran.stderr.slice(0, 200))
      if (isUrl) {
        const until = (await $.clock.now()) + CUSTOM_WAIT_MS
        while (!(await answers($, target)) && (await $.clock.now()) < until) {
          await pause($, 1000)
        }
      }
    } catch (error) {
      $.ui.toast('Start ging nicht: ' + String(error).slice(0, 200))
    } finally {
      isCustomStarting = false
      $.ui.invalidate('ui.render')
    }
  }
  if (target === '') {
    return
  }
  try {
    if (isUrl) {
      if (platform === 'windows') {
        await openInChrome($, target)
      } else {
        await $.process.run(platform === 'mac' ? ['open', target] : ['xdg-open', target])
      }
    } else {
      await open($, target)
    }
  } catch (error) {
    $.ui.toast('Could not open: ' + String(error).slice(0, 150))
  }
}

// One of the band's buttons. Each keeps its look (a drawing where it has one); an invisible region
// of hover.tsx over it shows a dim hint while the pointer is on it and runs the action on a click.
// Without regions, plain buttons.
function buttonOf($: Engine, ui: any, id: ButtonId, label: string, drawing?: string, isOnField = false, size = THUMB_SIZE, height = size) {
  const { Box, Button, Svg, Client } = ui
  const isDrawn = drawing !== undefined && Svg !== undefined && Client !== undefined
  const press = () => {
    $.clock.after(0, () => void pressButton($, id))
  }
  return (
    <Box key={'wrap-' + id} position="relative" flexShrink={0}>
      {isDrawn && !isOnField ? (
        <Svg key={'look-' + id} source={drawing} alt={label} width={size} height={height} />
      ) : (
        <Button key={id} label={isDrawn ? ' ' : label} dimColor onPress={press} />
      )}
      {isDrawn && isOnField && (
        <Box key={'field-' + id} position="absolute" top={0} left={0} right={0} bottom={0} alignItems="center" justifyContent="center">
          <Svg key={'look-' + id} source={drawing} alt={label} width={C_DRAWN} height={C_DRAWN} />
        </Box>
      )}
      {Client !== undefined && (
        <Box position="absolute" top={0} left={0} right={0} bottom={0}>
          <Client key={'hover-' + id} module="./hover.tsx" props={{ id }} width="100%" height="100%" />
        </Box>
      )}
    </Box>
  )
}

async function pickModel($: Engine, model: Model) {
  isPicking = false
  advisorModel = model
  await $.store.set('advisor-model:' + (await $.session.id()), model)
  $.ui.invalidate('ui.render')
  await advisor($)
}

async function rightClick($: Engine, id: ButtonId) {
  if (id === 'advisor') {
    isPicking = !isPicking
    isContextMenu = false
  } else if (id === 'compact') {
    await toggleAutoRenew($)
  } else if (id === 'handover') {
    isContextMenu = !isContextMenu
    isPicking = false
  } else if (id === 'gpu') {
    await gpuPost($, gpu.paused ? '/resume' : '/pause')
  } else if (id === 'yes') {
    // A right click on the thumb picks several answers; a middle click opens the settings.
    void openAnswers($)
  } else if (id === 'custom') {
    // A right click on the custom button opens the settings.
    settingsTab = 'buttons'
    void openSettings($)
  }
  $.ui.invalidate('ui.render')
}

// A middle click steps through a button's modes without the menu: the cache's auto-renew on and off,
// the context's modes in the menu's order.
async function middleClick($: Engine, id: ButtonId) {
  if (id === 'compact') {
    await toggleAutoRenew($)
    $.ui.invalidate('ui.render')
  } else if (id === 'handover') {
    const at = SHOWN_MODES.indexOf(contextMode)
    await pickContextMode($, SHOWN_MODES[(at + 1) % SHOWN_MODES.length] ?? 'handover')
  } else if (id === 'yes') {
    settingsTab = 'thumb'
    void openSettings($)
  }
}

async function pressButton($: Engine, id: ButtonId) {
  if (id === 'back') {
    if (lastBack !== undefined) {
      await openPdf($, lastBack)
    }
  } else if (id === 'advisor') {
    await advisor($)
  } else if (id === 'compact') {
    await renewNow($)
  } else if (id === 'idle') {
    await toggleIdleCompact($)
  } else if (id === 'custom') {
    await runCustom($)
  } else if (id === 'yes') {
    await sayYes($)
  } else if (id === 'gpu') {
    const ran = await $.command.run({ command: 'render-queue' }).catch(() => undefined)
    if (ran === undefined) $.ui.toast('Mod render-queue nicht geladen')
  } else if (contextMode === 'compact') {
    await compact($)
  } else if (contextMode === 'full') {
    await handoff($, lastIsWorking)
  } else if (contextMode === 'next') {
    await askNext($)
  } else {
    await askHandover($)
  }
}

// The dim hint, one line: cut with an ellipsis when the band is short of room.
// With the thumb it takes all the free room, so it starts at the band's left end.
// Without a hint it keeps no room: the hovered file name takes it, and the thumb stays.
function hintOf(Box: any, Text: any, fill = false) {
  return (
    <Box key="hint" marginRight={hint === undefined ? undefined : 'md'} flexGrow={fill ? 1 : 0} flexShrink={1} minWidth={hint === undefined ? 0 : cfg.textRoom}>
      <Text dimColor wrap="truncate-end">{hint === undefined ? '' : hintText(hint)}</Text>
    </Box>
  )
}

// A message from a hover region (hover.tsx) over one of these buttons: the pointer coming and going,
// a left and a right click. False when it is not about these buttons.
function handoffMessage($: Engine, data: { action?: string; id?: string } | undefined) {
  const id = data?.id as ButtonId | undefined
  if (id === undefined || !BUTTONS.includes(id)) {
    return false
  }
  if (data?.action === 'press') {
    $.clock.after(0, () => void pressButton($, id))
  } else if (data?.action === 'menu') {
    $.clock.after(0, () => void rightClick($, id))
  } else if (data?.action === 'cycle') {
    $.clock.after(0, () => void middleClick($, id))
  } else if (data?.action === 'enter' || data?.action === 'leave') {
    const nextHint = data.action === 'enter' ? id : hint === id ? undefined : hint
    if (nextHint !== hint) {
      hint = nextHint
      $.ui.invalidate('ui.render')
    }
  }
  return true
}

// Hands the pending handoff to a chat that is up and still empty, when its title is the handoff's.
async function deliverLate($: Engine, id: string) {
  try {
    if ((await $.session.messages()).length > 0) {
      return
    }
    const info = await $.mcp.call(SESSIONS, 'get_session', { session_id: 'self' })
    let title: string | undefined
    try {
      title = JSON.parse(textOf(info)).title
    } catch {
      // no title, no match
    }
    const pending = await takePending($, title, false)
    if (pending === undefined) {
      return
    }
    await givePending($, pending, id)
  } catch (error) {
    await log($, 'late handoff error: ' + String(error))
  }
}

// Puts the handoff in as a user row the model reads but the chat does not show, and links back.
async function givePending($: Engine, pending: Pending, id: string) {
  isRunning = false
  await $.store.set('back:' + id, pending.back)
  backFor = ''
  await log($, 'back link: ' + id + ' -> ' + pending.back.id)
  const appended = await $.session.append({
    message: { type: 'user', content: [{ type: 'text', text: pending.text }] },
  })
  if ('deny' in appended && appended.deny !== undefined) {
    await log($, 'append denied: ' + appended.deny + ', submitting instead')
    void $.prompt.submit({ text: pending.text })
  } else {
    await log($, 'handoff appended')
  }
  $.ui.invalidate('ui.render')
}

// The band: the thumb and the hint at the left end, then middle (the path buttons), then ⌾, the cache
// and the context button, each as the settings show it.
async function handoffBand($: Engine, e: any, ui: any, middle: any) {
  const { Box, Button, Text } = ui
  const id = await $.session.id()
  if (pendingChecked !== id) {
    pendingChecked = id
    $.clock.after(0, () => void deliverLate($, id))
  }
  if (backFor !== id) {
    backFor = id
    backTo = (await $.store.get('back:' + id)) as typeof backTo
  }
  const back = cfg.handover ? backTo : undefined
  await loadState($)
  if (!cfg.advisor) {
    isPicking = false
  }
  if (!cfg.handover) {
    isContextMenu = false
  }
  const isMenu = isPicking || isContextMenu
  const minutesLeft = e.props.isWorking || !cfg.compact ? 0 : await cacheLeft($, id)
  minutesShown = minutesLeft
  // Expired: a reply was cached once, its time is up, and nothing runs now.
  const isExpired = cfg.compact && !e.props.isWorking && minutesLeft === 0 && (cacheFrom.get(id) ?? 0) > 0
  isExpiredShown = isExpired
  if (cfg.handover && !contextOf.has(id)) {
    contextOf.set(id, 0)
    $.clock.after(0, () => void readContext($, id))
  }
  if (minutesLeft > 0) {
    $.clock.after(0, () => tick($))
  }
  lastIsWorking = e.props.isWorking
  lastBack = back
  const button = (id: 'yes' | 'advisor' | 'back', label: string) => buttonOf($, ui, id, label, plainField(id), false, C_FIELD_W, C_FIELD_H)
  const isThumbHere = thumbFits(e.props.bodyColumns ?? 200)
  const waiting = chatRow($, ui, e.props.bodyColumns ?? 200)

  const band = (
    <Box justifyContent="flex-end" alignItems="center" gap="sm">
      {isThumbHere && button('yes', '👍')}
      {!isContextMenu && (isThumbHere || hint !== undefined) && hintOf(Box, Text, isThumbHere)}
      {!isMenu && middle}
      {!isMenu && back !== undefined && button('back', '<<')}
      {/* After a right click on ⌾ the models stand left of it, the other buttons out of the way;
          the chosen model at full strength. */}
      {isPicking && MODELS.map(model => (
        <Button key={'model-' + model} label={MODEL_NAMES[model]} plain dimColor={model !== advisorModel} onPress={() => {
          $.clock.after(0, () => void pickModel($, model))
        }} />
      ))}
      {cfg.advisor && !isContextMenu && button('advisor', '⌾')}
      {!isMenu && settings.custom && buttonOf($, ui, 'custom', settings.customName.trim() || 'Custom',
        customField(customIcon(), isCustomStarting), false, C_FIELD_W, C_FIELD_H)}
      {!isMenu && gpuSeen && buttonOf($, ui, 'gpu', 'GPU', gpuField(), false, C_FIELD_W, C_FIELD_H)}
      {!isMenu && cfg.compact && buttonOf($, ui, 'compact', 'Cache', cacheField(e.props.isWorking && cfg.compact ? cfg.cacheMinutes : minutesLeft, isAutoRenew, isExpired), false, C_FIELD_W, C_FIELD_H)}
      {/* After a right click on the context button: its modes, the chosen one at full strength, and the
          compact-when-idle switch. */}
      {isContextMenu && SHOWN_MODES.map(mode => (
        <Button key={'cmode-' + mode} label={CONTEXT_MODE_NAMES[mode]} plain dimColor={mode !== contextMode} onPress={() => {
          $.clock.after(0, () => void pickContextMode($, mode))
        }} />
      ))}
      {isContextMenu && (
        <Box key="idle-switch" flexDirection="row" alignItems="center" gap="xs" marginLeft="md" flexShrink={0}>
          {buttonOf($, ui, 'idle', 'Idle', switchDrawing(isIdleCompact, C_DOT_RED), false, 30, 16)}
          <Text dimColor={!isIdleCompact} wrap="truncate-end">Idle compact</Text>
        </Box>
      )}
      {!isPicking && cfg.handover && buttonOf($, ui, 'handover', CONTEXT_LETTERS[contextMode], contextField(contextOf.get(id) ?? 0, isIdleCompact, contextMode, tokensOf.get(id)), false, C_FIELD_W, C_FIELD_H)}
    </Box>
  )
  // After a right click on the thumb: the answers to tick, in a box above the thumb at the band's left.
  const answerBox = !isAnswering || !cfg.thumb ? null : (
    <Box key="answers" flexDirection="column" alignItems="flex-start" marginBottom="sm">
      {answerList().map((one, i) => answerShown(one) === '' ? null : (
        <Button key={'answer-' + i} plain dimColor={!pickedAnswers.has(i)} label={(pickedAnswers.has(i) ? '☑ ' : '☐ ') + answerShown(one)} onPress={() => {
          if (pickedAnswers.has(i)) pickedAnswers.delete(i)
          else pickedAnswers.add(i)
          $.ui.invalidate('ui.render')
        }} />
      ))}
      <Box flexDirection="row" gap="md">
        <Button key="answers-send" label="Send" onPress={() => $.clock.after(0, () => void sendAnswers($))} />
        <Button key="answers-close" plain dimColor label="Cancel" onPress={() => {
          isAnswering = false
          $.ui.invalidate('ui.render')
        }} />
        <Button key="answers-edit" plain dimColor label="✎ edit" onPress={() => {
          isAnswering = false
          settingsTab = 'thumb'
          $.clock.after(0, () => void openSettings($))
        }} />
      </Box>
    </Box>
  )
  if (waiting === null && answerBox === null) return band
  return (
    <Box flexDirection="column" alignItems="stretch">
      {answerBox}
      {waiting}
      {band}
    </Box>
  )
}

// /import-chat, registered from register.tsx's session.start (one hook per event).
async function registerCommands($: Engine) {
  await $.command.register({
    name: 'import-chat',
    description: 'Einen exportierten Chat aus "Claude Handoffs" in diesen Chat laden',
    argumentHint: '[Nummer oder Name]',
  })
}

// The handoff hooks besides the band and the messages, which register.tsx routes here.
function registerHandoff(on: Parameters<Register>[0]) {
  // Compact when idle: the timer runs from the end of the main chat's reply to the next one.
  on('turn.start', async ($, e, next) => {
    if ((e as any).agentId === undefined) {
      isTurnRunning = true
      stopIdle()
      // A reply to the keep-alive keeps counting; anything else starts the count over.
      if (isRenewSent) {
        isRenewSent = false
      } else {
        renewCount = 0
      }
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if ((e as any).agentId === undefined) {
      isTurnRunning = false
      await loadState($)
      const chat = await $.session.id()
      const now = await $.clock.now()
      cacheFrom.set(chat, now)
      await $.store.set('cache-from:' + chat, now)
      void readContext($, chat)
      startIdle($)
      tick($)
    }
    return next(e)
  })


  on('command.run', { command: 'import-chat' }, async ($, e) => {
    const wanted = (e.args ?? '').trim()
    if (wanted === '') {
      await $.ui.open({ id: IMPORT_PANE, title: 'Chat importieren' })
      return { text: 'Waehle rechts einen exportierten Chat.' }
    }

    const files = await exportedChats($)
    const index = Number(wanted)
    const file = Number.isInteger(index) && index >= 1
      ? files[index - 1]
      : files.find(entry => entry.name.toLowerCase().includes(wanted.toLowerCase()))
    if (file === undefined) {
      return { text: `Kein exportierter Chat passt zu "${wanted}".` }
    }
    await importChat($, EXPORT_DIR + '\\' + file.name, file.name.replace(/\.txt$/, ''))

    return { text: `"${file.name}" importiert.` }
  })

  on('ui.render', { component: 'Pane', requestId: IMPORT_PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const files = await exportedChats($)

    return (
      <Box flexDirection="column">
        {files.length === 0 && <Text dimColor>Noch keine exportierten Chats.</Text>}
        {files.map((file, i) => (
          <Button
            key={'import-' + i}
            label={file.name.replace(/\.txt$/, '')}
            plain
            onPress={() => {
              void $.ui.close({ id: IMPORT_PANE })
              $.clock.after(0, () => void importChat($, EXPORT_DIR + '\\' + file.name, file.name.replace(/\.txt$/, '')))
            }}
          />
        ))}
      </Box>
    )
  })

  on('session.end', ($, e, next) => {
    if (e.reason === 'clear') {
      $.clock.after(AFTER_CLEAR_MS, async () => {
        isRunning = false
        const pending = await takePending($, undefined, true)
        if (pending !== undefined) {
          await givePending($, pending, await $.session.id())
        }
      })
    }

    return next(e)
  })

  // A chat that starts again after the handoff (the app ended its process instead of clearing it):
  // the handoff goes in as context of the start, and the band links back.
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    try {
      const pending = await takePending($, e.session_title, e.source === 'clear')
      if (pending === undefined) {
        return result
      }
      await $.store.set('back:' + e.session_id, pending.back)
      await log($, 'session start (' + e.source + '): handoff as context, back link ' + e.session_id + ' -> ' + pending.back.id)
      return { ...result, additionalContext: [...(result.additionalContext ?? []), pending.text] }
    } catch (error) {
      await log($, 'session start handoff error: ' + String(error))
      return result
    }
  })
}

// ---- The path buttons ----

// One round, single-colour emoji per path: the same dot sits in front of the path
// in the text and on its button, so the colour is the link between the two.
const DOTS = ['🔴', '🟠', '🟢', '🔵', '🟡', '🟣', '⚪']
const MAX_BUTTONS = DOTS.length

// Absolute paths on any system: a drive letter (C:\...), a POSIX path (/Users/..., /home/...)
// or one under the home folder (~/...). Backticked paths may hold spaces; bare ones end at
// whitespace or quoting. A bare POSIX path counts only under a usual top folder, so `and/or`
// or a URL's path does not turn into a button.
const PATH =
  /`([A-Za-z]:[\\/][^`\n]+|~?\/[^`\s\n/][^`\n]*\/[^`\n]+)`|(?<![A-Za-z0-9])([A-Za-z]:[\\/][^\s`"'<>|*?()[\]]+)|(?<![\w:/.~-])(~?\/(?:Users|home|Volumes|mnt|media|opt|srv|tmp|var|private|Applications|Library)\/[^\s`"'<>|*?()[\]]+)/g

// Short relative paths (`blender\shot\...`) resolve against the session's project folder (base).
// A relative path only counts when its first folder is a folder at the top of the project (read
// from disk, nothing to set up), so ordinary words with a slash do not turn into buttons.
let base = ''
let home = ''
let topFolders: string[] = []
let topFoldersOf = ''
let topFoldersAt = 0
// Matches nothing until a project folder is known.
let REL = /(?!)()()/g

// The pattern for relative paths: one of the project's top folders as first part.
function buildRelative() {
  const roots = topFolders
  if (roots.length === 0) {
    REL = /(?!)()()/g
    return
  }
  const first = roots.map(root => root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  REL = new RegExp(
    '`((?:' + first + ')[\\\\/][^`\\n]+)`|(?<![A-Za-z0-9:\\\\/._-])((?:' + first + ')[\\\\/][^\\s`"\'<>|*?()[\\]]+)',
    'gi',
  )
}

// Path -> colour index, handed out in order of first sight and kept for the session,
// so a path keeps its colour wherever it shows up again.
const colours = new Map<string, number>()
let nextColour = 0

const clean = (raw: string) =>
  raw
    .trim()
    .replace(/[.,;:!]+$/, '')
    .replace(/:\d+(:\d+)?$/, '')

// The parts of a path, whichever separator it uses, and the separator a path is written with.
const partsOf = (path: string) => path.split(/[\\/]/).filter(part => part !== '')
const sepOf = (path: string) => (/^[A-Za-z]:/.test(path) || path.includes('\\') ? '\\' : '/')
const nameOf = (path: string) => partsOf(path).pop() ?? path

// The shape tells the kind, the colour links text and button: hearts for videos, squares for
// images, dots for everything else. All lists share the colour order.
const HEARTS = ['❤️', '🧡', '💚', '💙', '💛', '💜', '🤍']
const SQUARES = ['🟥', '🟧', '🟩', '🟦', '🟨', '🟪', '⬜']
const VIDEO = /\.(mp4|mov|mkv|avi|webm|m4v|mxf)$/i
const IMAGE = /\.(png|jpe?g|webp|bmp|gif|tiff?|exr|hdr|tga|dpx)$/i
const TEXT = /\.(md|txt)$/i

function dotFor(path: string) {
  const key = path.toLowerCase()
  let index = colours.get(key)
  if (index === undefined) {
    index = nextColour++ % DOTS.length
    colours.set(key, index)
  }
  const set = VIDEO.test(path) ? HEARTS : IMAGE.test(path) ? SQUARES : DOTS
  return set[index]
}

const markFor = dotFor

// A cleaned path as an absolute one: relative paths get the project folder in front.
function absolute(raw: string) {
  const path = clean(raw)
  if (/^[A-Za-z]:[\\/]/.test(path)) {
    return path.replace(/\//g, '\\')
  }
  if (path.startsWith('~/')) {
    return home === '' ? '' : home + path.slice(1).replace(/\//g, sepOf(home))
  }
  if (path.startsWith('/')) {
    return path
  }
  if (base === '') {
    return ''
  }
  const sep = sepOf(base)
  return base + sep + partsOf(path).join(sep)
}

// The project folder of the session, so relative paths open in the project the chat runs in.
async function syncBase($: Engine) {
  await resolvePlatform($)
  try {
    const root = (await $.session.root()).replace(/[\\/]+$/, '')
    if (/^[A-Za-z]:[\\/]/.test(root)) {
      base = root.replace(/\//g, '\\')
    } else if (root.startsWith('/')) {
      base = root
    }
  } catch {
    // keep the last known folder
  }
  // The folders at the top of the project, read again when the project changes or after half a minute.
  if (base !== '' && (base !== topFoldersOf || Date.now() - topFoldersAt > 30000)) {
    topFoldersOf = base
    topFoldersAt = Date.now()
    try {
      const entries = await $.fs.list(base)
      topFolders = entries.filter(entry => entry.kind === 'dir').map(entry => entry.name)
    } catch {
      topFolders = []
    }
    buildRelative()
  }
}

// The distinct paths of a text (absolute and relative), in order of appearance, as absolute paths.
function pathsOf(text: string) {
  const hits = [...text.matchAll(PATH), ...text.matchAll(REL)]
    .map(match => ({ at: match.index ?? 0, raw: match[1] ?? match[2] ?? match[3] ?? '' }))
    .sort((a, b) => a.at - b.at)
  const found: string[] = []
  for (const { raw } of hits) {
    const path = absolute(raw)
    if (path.length > 3 && !found.some(known => known.toLowerCase() === path.toLowerCase())) {
      found.push(path)
    }
  }
  return found
}

// Which system the session runs on, read once from the environment: the open command,
// the temp folder and where ffmpeg may sit depend on it.
let platform: 'windows' | 'mac' | 'linux' | '' = ''
let TEMP = ''

async function resolvePlatform($: Engine) {
  if (platform !== '') {
    return
  }
  const windir = await $.env.get('windir')
  if (windir !== undefined || (await $.env.get('OS')) === 'Windows_NT') {
    platform = 'windows'
  } else if (await $.fs.exists('/System/Library/CoreServices')) {
    platform = 'mac'
  } else {
    platform = 'linux'
  }
  home = ((await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '').replace(/[\\/]+$/, '')
  TEMP = ((await $.env.get('TEMP')) ?? (await $.env.get('TMPDIR')) ?? (platform === 'windows' ? 'C:\\Windows\\Temp' : '/tmp')).replace(/[\\/]+$/, '')
}

const tempFile = (name: string) => TEMP + sepOf(TEMP) + name

// The person's choices from the settings pane, kept across sessions in the plugin's store.
// An empty program means the system's own app. textRoom: the columns kept for the hovered name and
// the buttons' hint. The rest is for the thumb, ⌾, C and H (handoff.tsx): which show, the idle and
// cache figures, the thumb's language and the advisor model a new chat starts with.
type Settings = {
  folderApp: string
  mediaApp: string
  threeDApp: string
  previews: boolean
  symbols: boolean
  textRoom: number
  thumb: boolean
  advisor: boolean
  compact: boolean
  handover: boolean
  idleMinutes: number
  idlePercent: number
  cacheMinutes: number
  renewLead: number
  renewMax: number
  language: Language
  advisorModel: Model
  // The thumb's own text per language; before 0.14 one text for all (thumbText).
  thumbTexts: Partial<Record<Language, string>>
  thumbText?: string
  // The custom button: its name (the hint), its symbol, what it opens (a web address, file or folder)
  // and what it starts when the address does not answer.
  custom: boolean
  customName: string
  customIcon: CustomIcon
  customOpen: string
  customStart: string
  // The answers of the thumb's right-click list; empty, the defaults. Before 0.18 one string, split at |.
  answerItems: { name: string; text: string }[]
  answers?: string
}
const DEFAULTS: Settings = {
  folderApp: '', mediaApp: '', threeDApp: '', previews: true, symbols: true, textRoom: 10,
  thumb: true, advisor: false, compact: true, handover: true,
  idleMinutes: 55, idlePercent: 50, cacheMinutes: 60, renewLead: 1, renewMax: 2, language: 'en', advisorModel: 'opus', thumbTexts: {},
  custom: false, customName: '', customIcon: 'play', customOpen: '', customStart: '', answerItems: [],
}
let settings: Settings = { ...DEFAULTS }
let isSettingsLoaded = false

// Hands the settings to the buttons of handoff.tsx.
function applySettings() {
  cfg.thumb = settings.thumb
  cfg.advisor = settings.advisor
  cfg.compact = settings.compact
  cfg.handover = settings.handover
  cfg.idleMinutes = settings.idleMinutes
  cfg.idlePercent = settings.idlePercent
  cfg.cacheMinutes = settings.cacheMinutes
  cfg.renewLead = settings.renewLead
  cfg.renewMax = settings.renewMax
  cfg.language = LANGUAGES.includes(settings.language) ? settings.language : 'en'
  cfg.advisorModel = MODELS.includes(settings.advisorModel) ? settings.advisorModel : 'opus'
  cfg.textRoom = settings.textRoom
  cfg.thumbText = settings.thumbTexts?.[cfg.language] ?? ''
}

async function loadSettings($: Engine) {
  if (isSettingsLoaded) {
    return
  }
  isSettingsLoaded = true
  try {
    const stored = (await $.store.get('settings')) as Partial<Settings> | undefined
    settings = { ...DEFAULTS, ...(stored ?? {}) }
    if (typeof settings.thumbText === 'string' && settings.thumbText !== '' && Object.keys(settings.thumbTexts ?? {}).length === 0) {
      settings.thumbTexts = { [settings.language]: settings.thumbText }
    }
    delete settings.thumbText
    if (typeof settings.answers === 'string' && settings.answers !== '' && settings.answerItems.length === 0) {
      settings.answerItems = settings.answers.split('|').map(part => ({ name: part.trim(), text: '' })).filter(one => one.name !== '')
    }
    delete settings.answers
  } catch {
    settings = { ...DEFAULTS }
  }
  applySettings()
}

async function saveSettings($: Engine, change: Partial<Settings>) {
  settings = { ...settings, ...change }
  applySettings()
  await $.store.set('settings', settings)
  if (change.idleMinutes !== undefined || change.cacheMinutes !== undefined || change.renewMax !== undefined || change.renewLead !== undefined) {
    idleChanged($)
  }
  $.ui.invalidate('ui.render')
}

// A whole number typed in the pane, kept when it lies in [least, most].
async function saveNumber($: Engine, field: 'textRoom' | 'idleMinutes' | 'idlePercent' | 'cacheMinutes' | 'renewLead' | 'renewMax', text: string) {
  const ranges = { textRoom: [8, 80], idleMinutes: [1, 600], idlePercent: [1, 100], cacheMinutes: [1, 600], renewLead: [1, 30], renewMax: [1, 48] } as const
  const [least, most] = ranges[field]
  const value = Math.round(Number(text.trim()))
  if (!Number.isFinite(value) || value < least || value > most) {
    $.ui.toast(least + ' to ' + most + ', please.')
    return
  }
  await saveSettings($, { [field]: value })
}

// Where installed, Directory Opus, the Chaos Player and F3D are only named in the settings pane, as
// paths to copy: every kind opens in the system's default app until a program is set.
const OPUS_SUBPATH = '\\GPSoftware\\Directory Opus\\dopusrt.exe'
const CHAOS_SUBPATH = '\\Chaos\\Player\\chaosplayer_qt5.exe'
const F3D_SUBPATH = '\\F3D\\bin\\f3d.exe'
let OPUS = ''
let CHAOS_PLAYER = ''
let F3D = ''
let isResolved = false

// Looked up once per load in the Program Files folders of this machine: no install path is baked in.
async function resolvePrograms($: Engine) {
  if (isResolved) {
    return
  }
  isResolved = true
  if (platform !== 'windows') {
    return
  }
  const candidates = [
    await $.env.get('ProgramFiles'),
    await $.env.get('ProgramW6432'),
    await $.env.get('ProgramFiles(x86)'),
  ]
  const roots = candidates.filter((root, i): root is string => root !== undefined && candidates.indexOf(root) === i)
  for (const root of roots) {
    if (F3D === '' && (await $.fs.exists(root + F3D_SUBPATH))) {
      F3D = root + F3D_SUBPATH
    }
    if (OPUS === '' && (await $.fs.exists(root + OPUS_SUBPATH))) {
      OPUS = root + OPUS_SUBPATH
    }
    if (CHAOS_PLAYER === '' && (await $.fs.exists(root + CHAOS_SUBPATH))) {
      CHAOS_PLAYER = root + CHAOS_SUBPATH
    }
  }
}

// Brings the Opus lister that shows a folder to the front. Written to the temp folder
// on use, so the mod needs no file of its own beside the module.
const FOCUS_OPUS = `# Brings the Directory Opus lister that shows the given folder to the front.
param([string]$Folder)
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class OpusWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, int f, int e);
  public static List<KeyValuePair<IntPtr,string>> Listers() {
    var r = new List<KeyValuePair<IntPtr,string>>();
    EnumWindows((h, l) => {
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      if (c.ToString() == "dopus.lister" && IsWindowVisible(h)) {
        var t = new StringBuilder(512); GetWindowText(h, t, 512);
        r.Add(new KeyValuePair<IntPtr,string>(h, t.ToString()));
      }
      return true;
    }, IntPtr.Zero);
    return r;
  }
  public static void Front(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    keybd_event(0x12, 0, 0, 0);          // a tap on Alt lets the call take the foreground
    SetForegroundWindow(h);
    keybd_event(0x12, 0, 2, 0);
  }
}
"@
$leaf = Split-Path $Folder -Leaf
$target = $null
for ($i = 0; $i -lt 12 -and $null -eq $target; $i++) {
  $listers = [OpusWin]::Listers()
  foreach ($l in $listers) { if ($l.Value -like "*$leaf*") { $target = $l.Key; break } }
  if ($null -eq $target) { Start-Sleep -Milliseconds 150 }
}
if ($null -eq $target -and $listers.Count -gt 0) { $target = $listers[0].Key }
if ($null -ne $target) { [OpusWin]::Front($target); "front" } else { "no lister" }
`

const MEDIA = /\.(png|jpe?g|webp|bmp|gif|tiff?|exr|hdr|tga|dpx|mp4|mov|mkv|avi|webm|m4v|mxf)$/i
// 3D files: meshes and exchange formats a viewer shows. Scene files (.blend, .hip) open in their own program (the system's default app: Blender, Houdini).
const MODEL3D = /\.(glb|gltf|fbx|obj|usd|usda|usdc|usdz|abc|stl|ply|3mf|dae)$/i

// Text files (TEXT, above) show in a pane of this chat instead of an outside app.
const VIEWER = 'bright-buttons-viewer'
const SETTINGS = 'bright-buttons-settings'
const VIEW_MAX_CHARS = 200000
let viewing: { path: string; text: string; isMarkdown: boolean } | undefined

async function view($: Engine, path: string) {
  const whole = String(await $.fs.read(path))
  const isCut = whole.length > VIEW_MAX_CHARS
  viewing = {
    path,
    text: isCut ? whole.slice(0, VIEW_MAX_CHARS) + '\n\n[... cut]' : whole,
    isMarkdown: /\.md$/i.test(path),
  }
  await $.ui.open({ id: VIEWER, title: nameOf(path) })
  $.ui.invalidate('ui.render')
}

// Starts a chosen program on a path without waiting for it: a long-running app must not be a
// child of this call, which ends it after 30 s.
function launch(program: string, path: string) {
  if (platform === 'windows') {
    return ['cmd.exe', '/c', 'start', '', program, path]
  }
  if (platform === 'mac' && /\.app\/?$/i.test(program)) {
    return ['open', '-a', program, path]
  }
  return ['sh', '-c', 'nohup "$0" "$1" >/dev/null 2>&1 &', program, path]
}

// The system's own way to open a path in its default app.
function openDefault(path: string) {
  return platform === 'windows' ? ['explorer.exe', path] : platform === 'mac' ? ['open', path] : ['xdg-open', path]
}

// A program set by its bare name (f3d.exe): the full path of one found on this computer by that
// name, else where Windows finds it on the PATH, else the name as it is.
async function programOf($: Engine, program: string) {
  if (program === '' || /[\\/]/.test(program)) {
    return program
  }
  const wanted = program.toLowerCase().replace(/\.exe$/, '')
  const known = [OPUS, CHAOS_PLAYER, F3D].find(full => full !== '' && nameOf(full).toLowerCase().replace(/\.exe$/, '') === wanted)
  if (known !== undefined) {
    return known
  }
  if (platform === 'windows') {
    try {
      const ran = await $.process.run(['where.exe', program], { timeoutMs: 5000 })
      const first = ran.stdout.split(/\r?\n/)[0]?.trim() ?? ''
      if (ran.exitCode === 0 && first !== '') {
        return first
      }
    } catch {
      // not found: the name as it is
    }
  }
  return program
}

async function open($: Engine, path: string) {
  await resolvePlatform($)
  await loadSettings($)
  let kind: 'file' | 'dir' | 'other' | undefined
  try {
    kind = (await $.fs.stat(path)).kind
  } catch {
    kind = undefined
  }
  if (kind === undefined) {
    $.ui.toast('Path does not exist: ' + path)
    return
  }
  const isFolder = kind === 'dir'
  if (!isFolder && TEXT.test(path)) {
    try {
      await view($, path)
    } catch (error) {
      $.ui.toast('Could not show: ' + String(error).slice(0, 150))
    }
    return
  }
  await resolvePrograms($)
  const folderApp = await programOf($, settings.folderApp)
  const mediaApp = await programOf($, settings.mediaApp)
  const threeDApp = await programOf($, settings.threeDApp)
  let command = openDefault(path)
  // Directory Opus set for folders (its dopusrt.exe): jump to the folder in a tab, an existing one if open.
  const isOpus = isFolder && /dopusrt\.exe$/i.test(folderApp)
  if (isOpus) {
    command = [folderApp, '/cmd', 'Go', path, 'NEWTAB=findexisting']
  } else if (isFolder && folderApp !== '') {
    command = launch(folderApp, path)
  } else if (!isFolder && MEDIA.test(path) && mediaApp !== '') {
    command = launch(mediaApp, path)
  } else if (!isFolder && MODEL3D.test(path) && threeDApp !== '') {
    command = launch(threeDApp, path)
  }
  try {
    const ran = await $.process.run(command)
    // The exit code of a default app or of a launcher that hands over means nothing,
    // but Opus reporting an error is worth seeing.
    if (isOpus && ran.exitCode !== 0) {
      $.ui.toast('Directory Opus: exit ' + ran.exitCode + ' ' + ran.stderr.slice(0, 120))
    }
    if (isOpus) {
      // Go switches the tab but leaves the window where it was: bring it forward.
      const script = tempFile('bright-buttons-focus-opus.ps1')
      await $.fs.write(script, FOCUS_OPUS)
      await $.process.run(
        ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Folder', path],
        { timeoutMs: 8000 },
      )
    }
  } catch (error) {
    $.ui.toast('Could not open: ' + String(error).slice(0, 150))
  }
}

// Preview of the newest image among the buttons, drawn as a small Svg in the band.
// ffmpeg makes a small PNG in the temp folder; render only reads the cache, the work runs after it.
const THUMB_HEIGHT = 72
// As high as the band's fields (C_FIELD_H, 28), so previews and buttons stand in one line.
const THUMB_DRAWN = C_FIELD_H
const thumbs = new Map<string, { jpg: string; width: number; height: number }>()
const thumbsPending = new Set<string>()
const thumbsFailed = new Set<string>()
// Letterbox colours in the order of the symbol lists (red, orange, green, blue, yellow, purple, white as grey).
const FRAMES = ['#e0303a', '#f5821f', '#3cb44b', '#3a78d8', '#f2c40f', '#8e44ad', '#b0b0b0']

// Flat symbols for the band in the path's colour, on a 24 x 24 grid; holes are cut, so any background shows through.
const ICON_DRAWN = 22
// The room kept at the band's left for the hovered file name (columns), so it never gets squeezed
// out: settings.textRoom.
// Columns kept for ⌾, C and H right of the paths: about 8 each, the gaps besides.
const othersRoom = () => 6 + 8 * [settings.advisor, settings.custom, settings.compact, settings.handover].filter(Boolean).length
// The columns the thumb takes at the band's left end, with its gap.
const THUMB_ROOM = 6
// Where the estimates fall short, the name gives way, down to this many columns.
const NAME_LEAST = 8
// About how many pixels a column of the band is wide in the desktop app.
const COLUMN_PIXELS = 9
// About how many columns a path takes in the band: a preview its width, a symbol or dot about three.
function columnsOf(path: string) {
  const thumb = settings.previews && MEDIA.test(path) ? thumbs.get(path.toLowerCase()) : undefined
  if (thumb === undefined) {
    return 3
  }
  const width = (THUMB_DRAWN * thumb.width) / Math.max(1, thumb.height)
  return Math.ceil((width + 6) / COLUMN_PIXELS)
}
// A disc in the colour with a sign cut out of it, so the background shows through the sign.
const disc = (colour: string, cut: string) =>
  `<mask id="cut"><rect width="24" height="24" fill="#fff"/><g fill="#000" stroke="#000">${cut}</g></mask>` +
  `<circle cx="12" cy="12.5" r="9.2" fill="${colour}" mask="url(#cut)"/>`
const ICONS: { test: (path: string) => boolean; draw: (colour: string) => string }[] = [
  {
    // A Blender file: the tilted ring with its eye and three arms, after the Blender logo.
    test: path => /\.blend\d*$/i.test(path),
    draw: c =>
      `<g fill="${c}" stroke="${c}" stroke-width="2.1" stroke-linecap="round">` +
      `<path stroke="none" fill-rule="evenodd" d="M6.8 14a7.7 7.2 0 1 0 15.4 0a7.7 7.2 0 1 0 -15.4 0z M9.6 13.1a4.6 3.9 0 1 0 9.2 0a4.6 3.9 0 1 0 -9.2 0z"/>` +
      `<ellipse stroke="none" cx="14.3" cy="13.1" rx="2.8" ry="2.4"/>` +
      `<path fill="none" d="M14 4.2 L18.2 9.2 M7.6 8.3 L16 8.3 M4.3 14.9 L9.6 10.2"/></g>`,
  },
  {
    // A Houdini scene or asset: a disc with a spiral cut out of it.
    test: path => /\.(hip|hiplc|hipnc|hda|hdalc|hdanc|otl)$/i.test(path),
    draw: c =>
      `<mask id="spiral"><circle cx="12" cy="12.5" r="9" fill="#fff"/>` +
      `<path d="M8.6 14.3 L8.6 14.0 L8.7 13.6 L9.0 13.3 L9.3 13.1 L9.7 12.9 L10.2 12.8 L10.7 12.9 L11.2 13.2 L11.6 13.6 L12.0 14.1 L12.2 14.7 L12.2 15.4 L12.0 16.1 L11.6 16.8 L11.0 17.4 L10.3 17.8 L9.4 18.0 L8.5 18.0 L7.6 17.7 L6.8 17.2 L6.1 16.4 L5.6 15.5 L5.3 14.4 L5.4 13.2 L5.8 12.1 L6.5 11.1 L7.4 10.3 L8.6 9.7 L9.9 9.5 L11.2 9.6 L12.5 10.1 L13.7 10.9 L14.7 12.0 L15.3 13.4 L15.6 14.9 L15.4 16.5 L14.8 18.0 L13.9 19.3 L12.6 20.4 L11.0 21.1 L9.2 21.4 L7.5 21.2 L5.7 20.5 L4.2 19.4 L3.0 17.9 L2.2 16.2 L2.0 14.2 L2.2 12.2" fill="none" stroke="#000" stroke-width="1.8" stroke-linecap="round"/></mask>` +
      `<circle cx="12" cy="12.5" r="9" fill="${c}" mask="url(#spiral)"/>`,
  },
  {
    // A Substance Painter or Designer file (.spp, .sbsar, .sbs, .spt, .spsm): a disc with a paint drop cut out of it.
    test: path => /\.(spp|sbsar|sbs|spt|spsm)$/i.test(path),
    draw: c =>
      disc(c, `<path stroke-width="0.5" stroke-linejoin="round" d="M12 6.3 C12 6.3 7.9 10.9 7.9 14.1 a4.1 4.1 0 0 0 8.2 0 C16.1 10.9 12 6.3 12 6.3z"/>`),
  },
  {
    // A Python or other script: curly braces (a single > looked like the band's page arrow).
    test: path => /\.(pyw?|ps1|psm1|sh|bat|cmd|js|mjs|cjs|ts|tsx|jsx)$/i.test(path),
    draw: c =>
      `<g fill="none" stroke="${c}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">` +
      '<path d="M9.5 5 C7 5 7 6.5 7 8.5 V10.5 C7 11.6 6.2 12.5 5 12.5 C6.2 12.5 7 13.4 7 14.5 V16.5 C7 18.5 7 20 9.5 20"/>' +
      '<path d="M14.5 5 C17 5 17 6.5 17 8.5 V10.5 C17 11.6 17.8 12.5 19 12.5 C17.8 12.5 17 13.4 17 14.5 V16.5 C17 18.5 17 20 14.5 20"/></g>',
  },
  {
    // A spreadsheet or table (Excel, CSV, ODS): an upright hash.
    test: path => /\.(xlsx?|xlsm|xlsb|csv|tsv|ods)$/i.test(path),
    draw: c =>
      `<path fill="none" stroke="${c}" stroke-width="2.0" stroke-linecap="round" d="M9.3 5V20.5M14.7 5V20.5M4.5 10H19.5M4.5 15.5H19.5"/>`,
  },
  {
    // A web page (HTML): two slashes.
    test: path => /\.(html?|xhtml)$/i.test(path),
    draw: c =>
      `<path fill="none" stroke="${c}" stroke-width="2.6" stroke-linecap="round" d="M10.2 5.5 L5.8 20M18.2 5.5 L13.8 20"/>`,
  },
  {
    // A log file: a slice of a tree trunk, rings, heart and a crack.
    test: path => /\.log$/i.test(path),
    draw: c =>
      `<g fill="none" stroke="${c}" stroke-width="1.7" stroke-linecap="round">` +
      `<circle cx="12" cy="13" r="8.2"/><circle cx="12" cy="13" r="4.6"/><path stroke-width="1.5" d="M18.2 7.6 L15.4 10.2"/></g>` +
      `<circle cx="12" cy="13" r="1.5" fill="${c}"/>`,
  },
  {
    // A video, until its preview is ready or where none can be made: a film reel.
    test: path => VIDEO.test(path),
    draw: c =>
      `<path transform="translate(1 0.5)" fill="${c}" fill-rule="evenodd" d="M2.50 12.00a8.5 8.5 0 1 0 17.0 0a8.5 8.5 0 1 0 -17.0 0zM8.90 7.30a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0zM13.37 10.55a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0zM11.66 15.80a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0zM6.14 15.80a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0zM4.43 10.55a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0zM10.10 12.00a0.9 0.9 0 1 0 1.8 0a0.9 0.9 0 1 0 -1.8 0z"/>`,
  },
  {
    // Data and settings (JSON, YAML, XML, INI, OCIO ...): a gear with eight short teeth and a hole.
    test: path => /\.(json|jsonl|json5|ya?ml|xml|toml|ini|cfg|conf|ocio|env)$/i.test(path),
    draw: c =>
      `<mask id="hub"><rect width="24" height="24" fill="#fff"/><circle cx="12" cy="12.5" r="2.3" fill="#000"/></mask>` +
      `<g fill="${c}" mask="url(#hub)"><circle cx="12" cy="12.5" r="6.3"/>` +
      `<rect x="10.55" y="5.0" width="2.9" height="2.2" rx="0.6" transform="rotate(0 12 12.5)"/><rect x="10.55" y="5.0" width="2.9" height="2.2" rx="0.6" transform="rotate(45 12 12.5)"/><rect x="10.55" y="5.0" width="2.9" height="2.2" rx="0.6" transform="rotate(90 12 12.5)"/><rect x="10.55" y="5.0" width="2.9" height="2.2" rx="0.6" transform="rotate(135 12 12.5)"/><rect x="10.55" y="5.0" width="2.9" height="2.2" rx="0.6" transform="rotate(180 12 12.5)"/><rect x="10.55" y="5.0" width="2.9" height="2.2" rx="0.6" transform="rotate(225 12 12.5)"/><rect x="10.55" y="5.0" width="2.9" height="2.2" rx="0.6" transform="rotate(270 12 12.5)"/><rect x="10.55" y="5.0" width="2.9" height="2.2" rx="0.6" transform="rotate(315 12 12.5)"/></g>`,
  },
  {
    // A 3D exchange file (USD, glTF, FBX, OBJ, Alembic ...): a wire cube, its visible edges.
    test: path => /\.(usd|usda|usdc|usdz|glb|gltf|fbx|obj|abc|ply|stl)$/i.test(path),
    draw: c =>
      `<path fill="none" stroke="${c}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" ` +
      `d="M12.00 3.90 L19.45 8.20 L19.45 16.80 L12.00 21.10 L4.55 16.80 L4.55 8.20Z` +
      `M12.00 12.50L4.55 8.20M12.00 12.50L19.45 8.20M12.00 12.50L12.00 21.10"/>`,
  },
  {
    // A PDF: a filled page, its corner folded down.
    test: path => /\.pdf$/i.test(path),
    draw: c =>
      `<g fill="${c}"><path d="M6.5 2.5H12.8V7.6a1.6 1.6 0 0 0 1.6 1.6H19.5V20a2 2 0 0 1-2 2H6.5a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2z"/>` +
      `<path stroke="${c}" stroke-width="0.8" stroke-linejoin="round" d="M14.3 2.9 L19.1 7.7 H14.3 Z"/></g>`,
  },
  {
    // Model weights (safetensors, checkpoints, GGUF): three linked nodes of a network cut out of a disc.
    test: path => /\.(safetensors|ckpt|pt|pth|gguf|onnx)$/i.test(path),
    draw: c =>
      disc(c, `<path fill="none" stroke-width="1.3" d="M12 8.2L8.2 15L15.8 15Z"/>` +
        `<g stroke="none"><circle cx="12" cy="8.2" r="1.9"/><circle cx="8.2" cy="15" r="1.9"/><circle cx="15.8" cy="15" r="1.9"/></g>`),
  },
  {
    // Markdown and text: just two lines of text, a long one over a short one.
    test: path => TEXT.test(path),
    draw: c =>
      `<g fill="${c}"><rect x="3" y="9.5" width="16" height="2.5" rx="1.25"/><rect x="3" y="15.5" width="12" height="2.5" rx="1.25"/></g>`,
  },
  {
    // A folder: no extension on the last part.
    test: path => !/\.[A-Za-z0-9]{1,5}$/.test(nameOf(path)),
    draw: c =>
      // Drawn at four fifths and a little low, so it stands no bigger than a dot and sits on the line.
      `<path transform="translate(2.4 3.9) scale(0.8)" fill="${c}" d="M2 6.5A1.5 1.5 0 0 1 3.5 5h5l2 2h10A1.5 1.5 0 0 1 22 8.5v10a1.5 1.5 0 0 1-1.5 1.5h-17A1.5 1.5 0 0 1 2 18.5z"/>`,
  },
]
let FFMPEG = ''
let isFfmpegResolved = false

async function resolveFfmpeg($: Engine) {
  if (isFfmpegResolved) {
    return
  }
  isFfmpegResolved = true
  await resolvePlatform($)
  const candidates =
    platform === 'windows'
      ? [await $.env.get('ProgramFiles'), await $.env.get('ProgramW6432')].map(root =>
          root === undefined ? undefined : root + '\\ffmpeg\\bin\\ffmpeg.exe',
        )
      : ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']
  for (const candidate of candidates) {
    if (candidate !== undefined && FFMPEG === '' && (await $.fs.exists(candidate))) {
      FFMPEG = candidate
    }
  }
  if (FFMPEG === '') {
    FFMPEG = 'ffmpeg'
  }
}

async function makeThumb($: Engine, path: string) {
  const key = path.toLowerCase()
  try {
    await resolveFfmpeg($)
    let hash = 0
    for (const char of key) {
      hash = (hash * 31 + char.charCodeAt(0)) | 0
    }
    // A small JPEG: the band's whole drawing has a size limit, and seven PNG previews outgrow it.
    const out = tempFile('bright-buttons-thumb-' + (hash >>> 0).toString(16) + '.jpg')
    const started = Date.now() - 2000
    const frame = ['-frames:v', '1', '-vf', 'scale=-2:' + THUMB_HEIGHT + ',hue=s=0,lutyuv=y=115+val*0.45', '-q:v', '6', out]
    // A video shows its frame at one second (a poster); a clip shorter than that its first frame.
    if (VIDEO.test(path)) {
      await $.process.run([FFMPEG, '-y', '-loglevel', 'error', '-ss', '1', '-i', path, ...frame], { timeoutMs: 15000 })
    }
    if (!VIDEO.test(path) || !(await $.fs.exists(out)) || (await $.fs.stat(out)).mtimeMs < started) {
      const ran = await $.process.run([FFMPEG, '-y', '-loglevel', 'error', '-i', path, ...frame], { timeoutMs: 15000 })
      if (ran.exitCode !== 0) {
        thumbsFailed.add(key)
        return
      }
    }
    const { base64 } = await $.fs.read(out, { as: 'bytes' })
    // JPEG size: the frame header (marker FFC0 to FFC2) holds height and width as 16-bit numbers.
    const bytes = atob(base64)
    let width = 0
    let height = 0
    for (let at = 2; at + 9 < bytes.length; ) {
      if (bytes.charCodeAt(at) !== 0xff) {
        break
      }
      const marker = bytes.charCodeAt(at + 1)
      if (marker >= 0xc0 && marker <= 0xc2) {
        height = (bytes.charCodeAt(at + 5) << 8) | bytes.charCodeAt(at + 6)
        width = (bytes.charCodeAt(at + 7) << 8) | bytes.charCodeAt(at + 8)
        break
      }
      at += 2 + ((bytes.charCodeAt(at + 2) << 8) | bytes.charCodeAt(at + 3))
    }
    if (width === 0 || height === 0) {
      thumbsFailed.add(key)
      return
    }
    thumbs.set(key, { jpg: base64, width, height })
    $.ui.invalidate('ui.render')
  } catch {
    // no preview, no error; a failed image is not tried again in this session
    thumbsFailed.add(key)
  } finally {
    thumbsPending.delete(key)
  }
}

// One worker makes the previews in turn: of several waits started in one render only one ran,
// which left the other previews waiting for good.
const thumbQueue: string[] = []
let isMakingThumbs = false

async function makeThumbs($: Engine) {
  try {
    for (let path = thumbQueue.shift(); path !== undefined; path = thumbQueue.shift()) {
      await makeThumb($, path)
    }
  } finally {
    isMakingThumbs = false
  }
}

// How many of the newest paths the band skips. The middle button held over a path and dragged
// left brings older paths in, dragged right newer ones, a path per DRAG_STEP columns.
// A new reply brings the band back to the newest.
const DRAG_STEP = 3
let skipped = 0
let skippedMax = 0
// Until when (clock ms) the small position bar under the paths shows: for a moment after each step.
let barUntil = 0
const BAR_SHOWS = 1800
// A step of the band (arrow click or drag) shows the position bar for a moment, then hides it again.
async function showBar($: Engine) {
  barUntil = (await $.clock.now()) + BAR_SHOWS
  $.clock.after(BAR_SHOWS + 50, () => $.ui.invalidate('ui.render'))
}
// The page arrows' region paths: never a real path.
const PAGE_NEWER = 'page-newer'
const PAGE_OLDER = 'page-older'
// The columns kept for a page arrow.
const PAGE_ROOM = 3
// A page arrow: a small chevron, under it how many paths lie that way, grey like the context's tokens.
const pageArrow = (isOlder: boolean, count: number) =>
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="22" viewBox="0 0 16 22">' +
  '<path d="' + (isOlder ? 'M6.2 3.5L9.7 7L6.2 10.5' : 'M9.8 3.5L6.3 7L9.8 10.5') + '" fill="none" stroke="#7a7a7a" stroke-width="1.3" ' +
  'stroke-linecap="round" stroke-linejoin="round"/>' +
  '<text x="8" y="19.5" text-anchor="middle" font-family="Segoe UI, system-ui, -apple-system, sans-serif" font-size="7.5" fill="#7a7a7a">' +
  count + '</text></svg>'
let repliesSeen = -1
// While the middle button is held: how many the band skipped at the press.
let grabbedAt: number | undefined

// What "Read from Claude" found: Claude's own settings that match these, filled in where they do.
let claudeNote = ''

// A language as Claude's settings may name it (`language`: "german", "Deutsch", "de" ...).
const LANGUAGE_WORDS: Record<Language, RegExp> = {
  en: /^(en|eng|english|englisch)\b/i,
  es: /^(es|spa|spanish|español|espanol|spanisch)\b/i,
  zh: /^(zh|chinese|中文|chinesisch|mandarin)/i,
  fr: /^(fr|french|français|francais|französisch|franzoesisch)\b/i,
  uk: /^(uk|ukrainian|українська|ukrainisch)/i,
  ja: /^(ja|japanese|日本語|japanisch)/i,
  ko: /^(ko|korean|한국어|koreanisch)/i,
  de: /^(de|ger|german|deutsch)\b/i,
}

async function readClaude($: Engine) {
  const filled: Partial<Settings> = {}
  const notes: string[] = []
  try {
    const read = await $.settings.read()
    const model = String(read.advisorModel ?? '').toLowerCase()
    const known = MODELS.find(one => model.includes(one))
    if (known !== undefined) {
      filled.advisorModel = known
      notes.push('advisor ' + MODEL_NAMES[known])
    } else {
      notes.push('no advisor model set')
    }
    const word = String(read.language ?? '').trim()
    const language = word === '' ? undefined : LANGUAGES.find(one => LANGUAGE_WORDS[one].test(word))
    if (language !== undefined) {
      filled.language = language
      notes.push('language ' + LANGUAGE_NAMES[language])
    } else {
      notes.push(word === '' ? 'no language set' : 'language "' + word + '" not in the list')
    }
    const isAuto = read.autoCompactEnabled !== false
    let at = ''
    try {
      const { context } = await $.session.usage({ breakdown: 'summary' })
      const breakdown = context.breakdown
      if (isAuto && breakdown?.autoCompactThreshold !== undefined && breakdown.rawMaxTokens > 0) {
        at = ' at ' + Math.round((100 * breakdown.autoCompactThreshold) / breakdown.rawMaxTokens) + ' %'
      }
    } catch {
      // the threshold stays unsaid
    }
    notes.push('auto-compact ' + (isAuto ? 'on' + at : 'off'))
  } catch (error) {
    notes.push('settings not readable: ' + String(error).slice(0, 80))
  }
  notes.push('cache time not readable by mods, cache minutes left as they are')
  claudeNote = 'Claude: ' + notes.join(' · ')
  await saveSettings($, filled)
  $.ui.toast(Object.keys(filled).length === 0 ? 'Nothing to fill in from Claude.' : 'Filled in from Claude: ' + Object.keys(filled).join(', ') + '.')
}

// The settings pane, kept small: a switch per option (each its own colour), the explanations behind a
// small (i) that shows them while the pointer is on it (a click keeps one open), the timings below a line.
let isChoosingLanguage = false
let isChoosingIcon = false
type Toggle = 'thumb' | 'advisor' | 'custom' | 'compact' | 'handover' | 'previews' | 'symbols'
const TOGGLES: readonly Toggle[] = ['thumb', 'advisor', 'custom', 'compact', 'handover', 'previews', 'symbols']
const TOGGLE_COLOURS: Record<Toggle, string> = {
  thumb: '#f5a524', advisor: '#8e4ec6', custom: '#d6409f', compact: '#3e7bd6', handover: '#30a46c', previews: '#12a594', symbols: '#e54666',
}
const INFO = {
  programs: 'The full path of a program, or the name of one found on this computer; Enter saves. Empty: the system\'s default app. Markdown and text files open in a pane of this chat.',
  previews: 'Small previews of images and videos on their path buttons.',
  symbols: 'A symbol for the file type on each path button.',
  textRoom: 'How many characters the hover text in the band keeps at least.',
  thumb: 'The thumb sends a short answer as if you had typed it, in the language of the flag. Each language keeps its own text; empty, its default. A right click on the thumb opens a pane to tick several answers (set them under "Answers", separated by |); a middle click opens these settings.',
  advisor: '⌾ runs /advisor. The model here is the one of new chats; a right click on ⌾ changes it for one chat.',
  compact: 'The cache button: its grey field is the prompt cache\'s time left and the ice lolly melts with it; run out, only a puddle and zz are left. A click renews the cache now; a right click turns auto-renew on or off for this chat (a red dot).',
  handover: 'The context button: its field is the context still free, grey up to 25 % used, then pale blue, from 50 % yellow, from 75 % red. A click runs its mode; a right click shows the modes (Compact, Handover, Handover & New Chat) and the switch for compact when idle (a red dot).',
  custom: 'A button of your own between ⌾ and the cache. A click opens what "Opens" names: a web address, a file or a folder. When the address does not answer and "Starts if needed" names a command or a .cmd/.bat/.sh file, that runs first, hidden, and the button waits for the address (up to 40 s, an orange dot meanwhile). The symbol is picked from a list. A right click on the button opens these settings.',
  idle: 'Compact when idle: after a reply, with nothing new for these minutes, the chat is compacted if at least this much of its context is used. On or off per chat, with a right click on the context button.',
  cache: 'How long the prompt cache holds after a reply. This only sets the display and auto-renew; it does not change Claude\'s prompt cache.',
  claude: 'Fills in what Claude\'s own settings hold: the advisor model and the language. Mods cannot read the cache time.',
  renew: 'Auto-renew: this many minutes before the cache clock runs out, a short message keeps the cache alive. Each costs a cache read and a short reply; after this many in a row it waits for your next message.',
} as const
type Info = keyof typeof INFO
// The (i) under the pointer, and the ones a click keeps open.
let infoHovered: Info | undefined
const infoKept = new Set<Info>()

function switchDrawing(isOn: boolean, colour: string) {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 16">' +
    '<rect x="0.5" y="0.5" width="29" height="15" rx="7.5" fill="' + (isOn ? colour : '#e4e4e4') + '" stroke="' + (isOn ? colour : '#d0d0d0') + '"/>' +
    '<circle cx="' + (isOn ? 22 : 8) + '" cy="8" r="5.6" fill="#fff"/></svg>'
}
function infoDrawing(isOpen: boolean) {
  const colour = isOpen ? '#3e7bd6' : '#9a9a9a'
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6.2" fill="none" stroke="' +
    (isOpen ? colour : '#b4b4b4') + '" stroke-width="1"/>' +
    '<circle cx="7" cy="4.1" r="0.85" fill="' + colour + '"/><rect x="6.35" y="5.9" width="1.3" height="4.6" rx="0.6" fill="' + colour + '"/></svg>'
}
const LINE = '<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1" viewBox="0 0 2000 1"><rect width="2000" height="1" fill="#e4e4e4"/></svg>'

// The switches and the (i) report through their hover regions (hover.tsx), as the band's buttons do.
function settingsMessage($: Engine, data: { action?: string; id?: string } | undefined) {
  const id = data?.id
  if (typeof id !== 'string') {
    return false
  }
  if (id.startsWith('set:')) {
    const key = id.slice(4) as Toggle
    if (data?.action === 'press' && TOGGLES.includes(key)) {
      $.clock.after(0, () => void saveSettings($, { [key]: !settings[key] }))
    }
    return true
  }
  if (id.startsWith('icon:')) {
    const icon = id.slice(5) as CustomIcon
    if (data?.action === 'press' && CUSTOM_ICON_LIST.includes(icon)) {
      isChoosingIcon = false
      $.clock.after(0, () => void saveSettings($, { customIcon: icon }))
    } else if (data?.action === 'press' && icon === ('open' as string)) {
      isChoosingIcon = !isChoosingIcon
      $.ui.invalidate('ui.render')
    }
    return true
  }
  if (id.startsWith('info:')) {
    const key = id.slice(5) as Info
    if (!(key in INFO)) {
      return true
    }
    if (data?.action === 'enter') {
      infoHovered = key
    } else if (data?.action === 'leave' && infoHovered === key) {
      infoHovered = undefined
    } else if (data?.action === 'press') {
      if (infoKept.has(key)) {
        infoKept.delete(key)
      } else {
        infoKept.add(key)
      }
    }
    $.ui.invalidate('ui.render')
    return true
  }
  return false
}

// The settings pane's tabs.
const SETTINGS_TABS = ['band', 'buttons', 'thumb', 'timings'] as const
type SettingsTab = (typeof SETTINGS_TABS)[number]
const TAB_NAMES: Record<SettingsTab, string> = { band: 'Band', buttons: 'Buttons', thumb: 'Thumb', timings: 'Timings' }
let settingsTab: SettingsTab = 'band'

function settingsPane($: Engine, ui: any, found: string[]) {
  const { Box, Text, Input, Button, Select, Svg, Client } = ui
  const isDrawn = Svg !== undefined && Client !== undefined
  const systemApp = platform === 'mac' ? 'Finder / default app' : platform === 'linux' ? 'default app (xdg-open)' : 'Explorer / default app'
  const region = (id: string, drawing: string, alt: string, wide: number, high: number) => (
    <Box key={'region-' + id} position="relative" flexShrink={0}>
      <Svg key={'look-' + id} source={drawing} alt={alt} width={wide} height={high} />
      <Box position="absolute" top={0} left={0} right={0} bottom={0}>
        <Client key={'hover-' + id} module="./hover.tsx" props={{ id }} width="100%" height="100%" />
      </Box>
    </Box>
  )
  const isOpen = (key: Info) => infoHovered === key || infoKept.has(key)
  const info = (key: Info) => isDrawn ? region('info:' + key, infoDrawing(isOpen(key)), 'info', 14, 14) : undefined
  const infoText = (keys: Info[], extra = '') => {
    const shown = keys.filter(isOpen)
    return shown.length === 0 ? undefined : (
      <Box key={'info-text-' + keys.join('-')} flexDirection="column" marginLeft="md">
        {shown.map(key => <Text key={'info-line-' + key} dimColor size="footnote">{INFO[key] + (key === 'programs' ? extra : '')}</Text>)}
      </Box>
    )
  }
  const row = (key: string, ...children: any[]) => (
    <Box key={'row-' + key} flexDirection="row" alignItems="center" gap="sm" flexWrap="wrap">{children.filter(child => child !== undefined && child !== false && child !== null)}</Box>
  )
  // Every switch in a column of one width, so the switches of the rows stand under each other.
  const TOGGLE_WIDTH = 24
  const toggle = (key: Toggle, text: string, glyph?: any) => (
    <Box key={'toggle-' + key} flexDirection="row" alignItems="center" gap="sm" width={TOGGLE_WIDTH} flexShrink={0}>
      {isDrawn
        ? region('set:' + key, switchDrawing(settings[key], TOGGLE_COLOURS[key]), text + (settings[key] ? ' on' : ' off'), 30, 16)
        : <Select key={key} options={[{ value: 'on', label: 'on' }, { value: 'off', label: 'off' }]} value={settings[key] ? 'on' : 'off'}
            onSelect={(value: string) => void saveSettings($, { [key]: value === 'on' })} />}
      {glyph}
      <Text key={'label-' + key} dimColor={!settings[key]}>{text}</Text>
      {info(key as Info)}
    </Box>
  )
  // A short field for a number, in a box of a few cells so several stand in a row.
  const number = (key: 'textRoom' | 'idleMinutes' | 'idlePercent' | 'cacheMinutes' | 'renewLead' | 'renewMax') => (
    <Box key={'box-' + key} width={15} flexShrink={0}>
      <Input key={key} value={String(settings[key])} submitLabel="✓" onSubmit={(value: string) => void saveNumber($, key, value)} />
    </Box>
  )
  const words = (key: string, text: string) => <Text key={'w-' + key} dimColor>{text}</Text>
  // The programs: the labels in one column, so the fields start at one edge.
  const program = (key: 'folderApp' | 'mediaApp' | 'threeDApp', text: string) => row(key,
    <Box key={'label-' + key} width={18} flexShrink={0}><Text dimColor>{text}</Text></Box>,
    <Input key={key} value={settings[key]} placeholder={systemApp} submitLabel="save"
      onSubmit={(value: string) => void saveSettings($, { [key]: value.trim() })} />,
  )
  const flag = (one: Language) => Svg === undefined
    ? undefined
    : <Svg key={'flag-' + one} source={FLAGS[one]} alt={LANGUAGE_NAMES[one]} width={21} height={14} />
  const now = settings.language
  const thumbGlyph = Svg === undefined ? <Text key="thumb-glyph">👍</Text> : <Svg key="thumb-glyph" source={THUMB} alt="thumb" width={16} height={16} />

  return (
    <Box flexDirection="column" gap="md">
      <Box key="tabs" flexDirection="row" gap="md">
        {SETTINGS_TABS.map(one => (
          <Button key={'tab-' + one} plain dimColor={one !== settingsTab} label={TAB_NAMES[one]} onPress={() => {
            settingsTab = one
            $.ui.invalidate('ui.render')
          }} />
        ))}
      </Box>
      {settingsTab === 'band' && (
        <Box key="tab-band" flexDirection="column" gap="md">
      {row('h-programs', <Text key="t" bold>Programs</Text>, info('programs'))}
      {infoText(['programs'], found.length > 0 ? ' Found: ' + found.join(' · ') : '')}
      {program('folderApp', 'Folders')}
      {program('mediaApp', 'Images and videos')}
      {program('threeDApp', '3D files')}
      {row('band', toggle('previews', 'Previews'), toggle('symbols', 'File symbols'))}
      {infoText(['previews', 'symbols'])}
      {row('textRoom', words('room', 'Hover text room'), number('textRoom'), words('room-chars', 'characters'), info('textRoom'))}
      {infoText(['textRoom'])}
        </Box>
      )}
      {settingsTab === 'buttons' && (
        <Box key="tab-buttons" flexDirection="column" gap="md">
      {row('buttons', toggle('advisor', 'Advisor'), toggle('compact', 'Cache'), toggle('handover', 'Context window'))}
      {infoText(['advisor', 'compact', 'handover'])}
      {row('custom', toggle('custom', 'Custom'),
        settings.custom && words('custom-name', 'named'),
        settings.custom && (
          <Box key="box-customName" width={22} flexShrink={0}>
            <Input key="customName" value={settings.customName} placeholder="Flowchart" submitLabel="✓"
              onSubmit={(value: string) => void saveSettings($, { customName: value.trim() })} />
          </Box>
        ),
        settings.custom && words('custom-symbol', 'symbol'),
        settings.custom && isDrawn && region('icon:open', customField(customIcon(), false), CUSTOM_ICON_NAMES[customIcon()], 19, 18),
        settings.custom && (
          <Button key="icon-open" plain dimColor label={(isDrawn ? '' : CUSTOM_ICON_NAMES[customIcon()] + ' ') + (isChoosingIcon ? '▴' : '▾')} onPress={() => {
            isChoosingIcon = !isChoosingIcon
            $.ui.invalidate('ui.render')
          }} />
        ))}
      {settings.custom && isChoosingIcon && (
        <Box key="icons" flexDirection="row" flexWrap="wrap" gap="md" marginLeft="md">
          {CUSTOM_ICON_LIST.map(icon => (
            <Box key={'icon-' + icon} flexDirection="row" alignItems="center" gap="xs">
              {isDrawn && region('icon:' + icon, customField(icon, false), CUSTOM_ICON_NAMES[icon], 25, 24)}
              <Button key={'pick-icon-' + icon} plain dimColor={icon !== customIcon()} label={CUSTOM_ICON_NAMES[icon]} onPress={() => {
                isChoosingIcon = false
                $.clock.after(0, () => void saveSettings($, { customIcon: icon }))
              }} />
            </Box>
          ))}
        </Box>
      )}
      {settings.custom && row('customOpen',
        <Box key="label-customOpen" width={18} flexShrink={0}><Text dimColor>Opens</Text></Box>,
        <Input key="customOpen" value={settings.customOpen} placeholder="http://localhost:8791 or a path" submitLabel="save"
          onSubmit={(value: string) => void saveSettings($, { customOpen: value.trim() })} />)}
      {settings.custom && row('customStart',
        <Box key="label-customStart" width={18} flexShrink={0}><Text dimColor>Starts if needed</Text></Box>,
        <Input key="customStart" value={settings.customStart} placeholder="a command or a .cmd file (optional)" submitLabel="save"
          onSubmit={(value: string) => void saveSettings($, { customStart: value.trim() })} />)}
      {infoText(['custom'])}
      {settings.advisor && row('advisor-models', words('advisor-model', 'Default:'),
        ...MODELS.map(model => (
          <Button key={'advisor-' + model} plain dimColor={model !== settings.advisorModel} label={MODEL_NAMES[model]} onPress={() => {
            $.clock.after(0, () => void saveSettings($, { advisorModel: model }))
          }} />
        )))}
        </Box>
      )}
      {settingsTab === 'thumb' && (
        <Box key="tab-thumb" flexDirection="column" gap="md">
      {row('thumb', toggle('thumb', 'Thumb', thumbGlyph),
        settings.thumb && words('sends', 'sends'),
        settings.thumb && (
          <Input key={'thumbText-' + now} value={settings.thumbTexts[now] ?? ''} placeholder={YES[now]} submitLabel="save"
            onSubmit={(value: string) => void saveSettings($, { thumbTexts: { ...settings.thumbTexts, [now]: value.trim() } })} />
        ),
        settings.thumb && flag(now),
        settings.thumb && (
          <Button key="translate" label={isTranslating ? 'Translating…' : 'Translate to ' + LANGUAGE_NAMES[now]} onPress={() => $.clock.after(0, () => void translateAnswers($))} />
        ),
        settings.thumb && (
          <Button key="language-open" plain dimColor label={LANGUAGE_NAMES[now] + (isChoosingLanguage ? '  ▴' : '  ▾')} onPress={() => {
            isChoosingLanguage = !isChoosingLanguage
            $.ui.invalidate('ui.render')
          }} />
        ))}
      {settings.thumb && (
        <Box key="answers" flexDirection="column" gap="xs">
          {row('h-answers', <Text key="t" bold>Answers (right click on the thumb)</Text>,
            <Button key="answers-reset" plain dimColor label="↺ defaults" onPress={() => $.clock.after(0, () => void saveSettings($, { answerItems: [] }))} />)}
          {answerList().map((one, i) => {
            const text = draftText.get(i) ?? (one.text.trim() || one.name.trim())
            const isLong = isLongAnswer(text)
            const name = draftName.get(i) ?? one.name
            // A long answer shows its short name; the text is folded away until the arrow opens it (a name is asked for first).
            const isUnfolded = isLong && (openedAnswers.has(i) || name.trim() === '')
            const textField = (
              <Box key={'box-text-' + i} width={52} flexShrink={0}>
                <Input key={'answer-text-' + i + '-' + draftRound} value={text} rows={isLong ? 3 : 1} submitLabel=""
                  onInput={(value: string) => {
                    const was = isLongAnswer(draftText.get(i) ?? text)
                    draftText.set(i, value)
                    answersSoon($)
                    if (was !== isLongAnswer(value)) $.ui.invalidate('ui.render')
                  }}
                  onSubmit={(value: string) => {
                    draftText.set(i, value)
                    $.clock.after(0, () => void commitAnswers($))
                  }} />
              </Box>
            )
            return (
              <Box key={'answer-' + i} flexDirection="column" gap="xs" marginBottom="sm">
                {isLong && row('answer-name-' + i,
                  <Box key={'box-name-' + i} width={40} flexShrink={0}>
                    <Input key={'answer-name-' + i + '-' + draftRound} value={name} placeholder="short name for the list" submitLabel=""
                      onInput={(value: string) => {
                        draftName.set(i, value)
                        answersSoon($)
                      }}
                      onSubmit={(value: string) => {
                        draftName.set(i, value)
                        $.clock.after(0, () => void commitAnswers($))
                      }} />
                  </Box>,
                  <Button key={'answer-fold-' + i} plain dimColor label={isUnfolded ? '▴' : '▾'} onPress={() => {
                    if (openedAnswers.has(i)) openedAnswers.delete(i)
                    else openedAnswers.add(i)
                    $.ui.invalidate('ui.render')
                  }} />,
                  <Button key={'answer-del-' + i} plain dimColor label="✕" onPress={() => $.clock.after(0, () => void saveAnswers($, currentList().filter((_, n) => n !== i)))} />)}
                {!isLong && row('answer-short-' + i, textField,
                  <Button key={'answer-del-' + i} plain dimColor label="✕" onPress={() => $.clock.after(0, () => void saveAnswers($, currentList().filter((_, n) => n !== i)))} />)}
                {isLong && isUnfolded && textField}
              </Box>
            )
          })}
          {row('answer-add',
            <Box key="box-answer-new-text" width={52} flexShrink={0}>
              <Input key={'answer-new-text-' + draftRound} value={newAnswer.text} rows={isLongAnswer(newAnswer.text) ? 3 : 1} placeholder="+ a new answer" submitLabel=""
                onInput={(value: string) => {
                  const was = isLongAnswer(newAnswer.text)
                  newAnswer.text = value
                  if (was !== isLongAnswer(value)) $.ui.invalidate('ui.render')
                }}
                onSubmit={(value: string) => {
                  newAnswer.text = value
                  $.clock.after(0, () => void addAnswer($))
                }} />
            </Box>,
            <Button key="answer-add-button" label="add" onPress={() => $.clock.after(0, () => void addAnswer($))} />)}
          {isLongAnswer(newAnswer.text) && (
            <Box key="box-answer-new-name" width={30} flexShrink={0}>
              <Input key={'answer-new-name-' + draftRound} value={newAnswer.name} placeholder="short name for the list" submitLabel=""
                onInput={(value: string) => { newAnswer.name = value }}
                onSubmit={(value: string) => {
                  newAnswer.name = value
                  $.clock.after(0, () => void addAnswer($))
                }} />
            </Box>
          )}
        </Box>
      )}
      {infoText(['thumb'])}
      {settings.thumb && isChoosingLanguage && (
        <Box key="languages" flexDirection="row" flexWrap="wrap" gap="md" marginLeft="md">
          {LANGUAGES.map(one => (
            <Box key={'language-' + one} flexDirection="row" alignItems="center" gap="xs">
              {flag(one)}
              <Button key={'pick-' + one} plain dimColor={one !== now} label={LANGUAGE_NAMES[one]} onPress={() => {
                isChoosingLanguage = false
                $.clock.after(0, () => void saveSettings($, { language: one }))
              }} />
            </Box>
          ))}
        </Box>
      )}
        </Box>
      )}
      {settingsTab === 'timings' && (
        <Box key="tab-timings" flexDirection="column" gap="md">
      {row('idle', words('idle-a', 'Auto-Compact after'), number('idleMinutes'), words('idle-b', 'idle min, if'), number('idlePercent'),
        words('idle-c', '% of the context are used'), info('idle'))}
      {infoText(['idle'])}
      {row('cache', words('cache-a', 'Cache clock'), number('cacheMinutes'), words('cache-b', 'min'), info('cache'),
        <Button key="read-claude-button" plain dimColor label="↻ Read from Claude" onPress={() => {
          $.clock.after(0, () => void readClaude($))
        }} />,
        info('claude'))}
      {infoText(['cache', 'claude'])}
      {claudeNote !== '' && <Text dimColor size="footnote">{claudeNote}</Text>}
      {row('renew', words('renew-a', 'Auto-Renew cache'), number('renewLead'), words('renew-b', 'min before, at most'), number('renewMax'),
        words('renew-c', 'times in a row'), info('renew'))}
      {infoText(['renew'])}
        </Box>
      )}

      <Text dimColor size="caption">{(platform === '' ? 'unknown' : platform) + (base === '' ? '' : ' · ' + base)}</Text>
    </Box>
  )
}

// The path under the pointer in the band, if any: its file name shows dim beside the buttons.
let hovered: string | undefined
// A short note after a right click copied a path; it stands where the hovered name would.
let copiedNote: string | undefined

// The settings pane, from /bright-buttons and a right click on the thumb.
async function openSettings($: Engine) {
  await resolvePlatform($)
  await loadSettings($)
  await resolvePrograms($)
  await $.ui.open({ id: SETTINGS, title: 'Bright buttons' })
}

export const register: Register = on => {
  registerHandoff(on)

  // /bright-buttons opens the settings pane.
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'bright-buttons', description: 'Settings of the bright buttons: programs, band, thumb, advisor, compact, handover, language' })
    await registerCommands($)
    await loadSettings($)
    $.clock.every(3000, () => void pollGpu($))
    void pollGpu($)
    $.clock.every(4000, () => void pollChats($))
    void pollChats($)
    return next(e)
  })

  on('command.run', { command: 'bright-buttons' }, async $ => {
    await openSettings($)
    return { text: 'Bright buttons settings opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: SETTINGS }, async ($, e) => {
    await resolvePlatform($)
    await loadSettings($)
    await resolvePrograms($)
    const ui = $.ui.resolve(e) as any
    const found = [OPUS !== '' ? 'Directory Opus: ' + OPUS : '', CHAOS_PLAYER !== '' ? 'Chaos Player: ' + CHAOS_PLAYER : '', F3D !== '' ? 'F3D: ' + F3D : ''].filter(line => line !== '')
    // Should drawing the pane fail, it says why instead of staying empty.
    try {
      return settingsPane($, ui, found)
    } catch (error) {
      await log($, 'settings pane error: ' + String((error as any)?.stack ?? error))
      return <ui.Text>{'The settings could not be drawn: ' + String(error)}</ui.Text>
    }
  })

  // The band's path regions (hit.tsx) post a left click as `open`, a right click as `show`,
  // and the middle button's press, drag and release.
  on('ui.message', async ($, e, next) => {
    const data = (e as any).data as { action?: string; path?: string; id?: string; dx?: number } | undefined
    if (handoffMessage($, data) || settingsMessage($, data)) {
      return {}
    }
    const path = data?.path
    if (typeof path !== 'string') {
      return next(e)
    }
    // A left click on a page arrow moves the band by one path; the rest of its posts are dropped
    // (a middle-button drag over it pages as over a path).
    // A tab of a waiting chat: a left click opens that chat, the rest is dropped.
    if (path.startsWith(CHAT_REGION)) {
      const chat = chats.find(one => CHAT_REGION + one.id === path)
      if (data?.action === 'open' && chat !== undefined) {
        $.clock.after(0, () => void openChat($, chat))
      } else if (data?.action === 'enter' && chatHovered !== path) {
        chatHovered = path
        $.ui.invalidate('ui.render')
      } else if (data?.action === 'leave' && chatHovered === path) {
        chatHovered = undefined
        $.ui.invalidate('ui.render')
      }
      return {}
    }
    if (path === PAGE_NEWER || path === PAGE_OLDER) {
      if (data?.action === 'open') {
        skipped = path === PAGE_NEWER ? Math.max(0, skipped - 1) : Math.min(skippedMax, skipped + 1)
        await showBar($)
        $.ui.invalidate('ui.render')
        return {}
      }
      if (data?.action !== 'grab' && data?.action !== 'drag' && data?.action !== 'release') {
        return {}
      }
    }
    if (data?.action === 'grab' || data?.action === 'drag') {
      // A drag whose press was not delivered (one post a frame) starts from where the band stands.
      if (data.action === 'grab' || grabbedAt === undefined) {
        grabbedAt = skipped
      }
      const steps = data.action === 'drag' ? Math.round(-(data.dx ?? 0) / DRAG_STEP) : 0
      const moved = Math.min(skippedMax, Math.max(0, grabbedAt + steps))
      if (moved !== skipped || data.action === 'grab') {
        if (moved !== skipped) {
          await showBar($)
        }
        skipped = moved
        $.ui.invalidate('ui.render')
      }
    } else if (data?.action === 'release') {
      grabbedAt = undefined
      $.ui.invalidate('ui.render')
    } else if (data?.action === 'enter' || data?.action === 'leave') {
      const nextHovered = data.action === 'enter' ? path : hovered === path ? undefined : hovered
      if (nextHovered !== hovered) {
        hovered = nextHovered
        $.ui.invalidate('ui.render')
      }
    } else if (data?.action === 'show') {
      // Right click: the full path goes to the clipboard, a dim note in the band says so for a moment.
      const copied = await $.ui.copy({ text: path, surface: e.surface })
      if (!copied.isCopied) {
        $.ui.toast('Could not copy: ' + path)
        return {}
      }
      copiedNote = 'Path copied'
      $.ui.invalidate('ui.render')
      const note = copiedNote
      $.clock.after(1500, () => {
        if (copiedNote === note) {
          copiedNote = undefined
          $.ui.invalidate('ui.render')
        }
      })
    } else if (data?.action === 'open') {
      $.clock.after(0, () => void open($, path))
    }
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: VIEWER }, async ($, e) => {
    const { Box, Text, Markdown } = $.ui.resolve(e)
    if (viewing === undefined) {
      return <Text dimColor>No file open.</Text>
    }
    return (
      <Box flexDirection="column">
        <Text dimColor>{viewing.path}</Text>
        {viewing.isMarkdown ? <Markdown text={viewing.text} /> : <Text>{viewing.text}</Text>}
      </Box>
    )
  })

  // Paths in the transcript get their dot in front.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    await syncBase($)
    // A code block has a copy button, so no dot goes inside it: its dots stand on a
    // line above, in the order of its paths. Everywhere else the dot sits before the path,
    // which shows only as its file name (a folder with its parent); the button keeps the full path.
    const dotted = (whole: string, quoted?: string, bare?: string) => {
      const raw = quoted ?? bare ?? ''
      const path = absolute(raw)
      if (path.length <= 3) {
        return whole
      }
      const tail = quoted === undefined ? (raw.match(/[.,;:!]+$/)?.[0] ?? '') : ''
      // A last part without an extension is a folder: it shows with its parent, as many folders share a name.
      const parts = partsOf(path)
      const isFolder = !/\.[A-Za-z0-9]{1,5}$/.test(parts[parts.length - 1] ?? '')
      const name = parts.slice(isFolder ? -2 : -1).join(sepOf(path)) || path
      return `${markFor(path)} \`${name}\`${tail}`
    }
    // Marked paths wait as placeholders, so the relative pass cannot match a shortened name again.
    const inline = (part: string) => {
      const done: string[] = []
      // PATH has three groups (quoted, bare drive path, bare POSIX path), REL two; past them come
      // the offset (a number) and the text.
      const park = (...args: unknown[]) => {
        const group = (i: number) => (typeof args[i] === 'string' ? (args[i] as string) : undefined)
        const marked = dotted(args[0] as string, group(1), group(2) ?? group(3))
        if (marked === args[0]) {
          return marked as string
        }
        done.push(marked)
        return `\u0000${done.length - 1}\u0000`
      }
      return part
        .replace(PATH, park)
        .replace(REL, park)
        .replace(/\u0000(\d+)\u0000/g, (_, i) => done[Number(i)] ?? '')
    }
    const text = e.props.text
      .split(/(^```[^\n]*\n[\s\S]*?^```[^\n]*$)/m)
      .map((part, i) =>
        i % 2 === 0 ? inline(part) : (() => {
          const dots = pathsOf(part).map(markFor)
          return dots.length === 0 ? part : dots.join(' ') + '\n\n' + part
        })(),
      )
      .join('')
    return next(text === e.props.text ? e : { ...e, props: { ...e.props, text } })
  })

  // The band: the thumb at the left end, the paths, then ⌾, C and H (handoff.tsx). A survey or choice
  // box holds the band: the paths go on a row above it, the box stays untouched, the other buttons wait.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const started = Date.now()
    try {
      const drawn = await drawBand($, e, next)
      const took = Date.now() - started
      if (took > 1000 || !bandLogged) {
        bandLogged = true
        await log($, 'band drawn in ' + took + ' ms')
      }
      return drawn
    } catch (error) {
      await log($, 'band error: ' + String((error as any)?.stack ?? error).slice(0, 600))
      return next(e)
    }
  })
}

async function drawBand($: Engine, e: any, next: any): Promise<any> {
    await syncBase($)
    await loadSettings($)
    const ui = $.ui.resolve(e) as any
    const hasButtons = settings.thumb || settings.advisor || settings.compact || settings.handover
    const messages = await $.session.messages()
    // Every path of the chat, newest reply first (at most a few hundred); the band shows seven of
    // them, newest on the left, from where a middle-button drag has moved it.
    const replies = messages.filter(message => message.role === 'assistant')
    if (replies.length !== repliesSeen) {
      repliesSeen = replies.length
      skipped = 0
    }
    const all: string[] = []
    for (const message of [...replies].reverse()) {
      for (const path of pathsOf(message.text).reverse()) {
        if (!all.some(known => known.toLowerCase() === path.toLowerCase())) {
          all.push(path)
        }
      }
      if (all.length >= 300) {
        break
      }
    }
    // As many paths as fit beside the room kept for the name: a narrow band shows fewer,
    // the oldest of the seven left out, so nothing pushes the name past the band's left edge.
    const fitting = (from: number) => {
      let room = (e.props.bodyColumns ?? 200) - settings.textRoom - othersRoom() - (from > 0 ? PAGE_ROOM : 0) - (all.length > from + 1 ? PAGE_ROOM : 0)
      let count = 0
      for (const path of all.slice(from, from + MAX_BUTTONS)) {
        room -= columnsOf(path)
        if (room < 0 && count > 0) {
          break
        }
        count += 1
      }
      return count
    }
    skippedMax = Math.max(0, all.length - fitting(0))
    skipped = Math.min(skipped, skippedMax)
    const paths = all.slice(skipped, skipped + fitting(skipped))
    const olderCount = Math.max(0, all.length - skipped - paths.length)
    if (paths.length === 0) {
      return e.props.hasSurvey || !hasButtons ? next(e) : handoffBand($, e, ui, null)
    }

    const { Box, Button, Text, Svg, Client } = ui
    // Images and videos show as a pale grey preview with bars in their symbol's colour; until the
    // preview is ready (or when it cannot be made) the symbol stands in.
    const previewOf = (path: string, i: number) => {
      if (Svg === undefined || !settings.previews || !MEDIA.test(path)) {
        return null
      }
      const key = path.toLowerCase()
      const thumb = thumbs.get(key)
      if (thumb === undefined) {
        if (!thumbsPending.has(key) && !thumbsFailed.has(key)) {
          thumbsPending.add(key)
          thumbQueue.push(path)
          if (!isMakingThumbs) {
            isMakingThumbs = true
            $.clock.after(0, () => void makeThumbs($))
          }
        }
        return null
      }
      const symbol = dotFor(path)
      const colour = FRAMES[colours.get(key) ?? 0] ?? '#b0b0b0'
      const bar = Math.max(2, Math.round(thumb.height * 0.13))
      const width = Math.max(1, Math.round((THUMB_DRAWN * thumb.width) / Math.max(1, thumb.height)))
      const data = 'data:image/jpeg;base64,' + thumb.jpg
      const source =
        `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
        `width="${thumb.width}" height="${thumb.height}" viewBox="0 0 ${thumb.width} ${thumb.height}">` +
        // A pale grey picture with round corners and a bar in the symbol's colour at top and bottom.
        `<clipPath id="round"><rect width="${thumb.width}" height="${thumb.height}" rx="6.5"/></clipPath>` +
        `<image width="${thumb.width}" height="${thumb.height}" href="${data}" xlink:href="${data}" clip-path="url(#round)"/>` +
        `<g clip-path="url(#round)" fill="${colour}"><rect width="${thumb.width}" height="${bar}"/>` +
        `<rect y="${thumb.height - bar}" width="${thumb.width}" height="${bar}"/></g></svg>`
      return <Svg key={'look-' + i} source={source} alt={symbol + ' ' + nameOf(path)} width={width} height={THUMB_DRAWN} />
    }
    // Blender files, text files and folders show a flat symbol in their colour; a click works as on a dot.
    const iconOf = (path: string, i: number) => {
      const icon = Svg === undefined || Client === undefined || !settings.symbols ? undefined : ICONS.find(one => one.test(path))
      if (icon === undefined) {
        return null
      }
      const colour = FRAMES[colours.get(path.toLowerCase()) ?? 0] ?? '#b0b0b0'
      const source =
        `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${icon.draw(colour)}</svg>`
      return <Svg key={'look-' + i} source={source} alt={dotFor(path) + ' ' + nameOf(path)} width={ICON_DRAWN} height={ICON_DRAWN} />
    }
    // Every path the same frame: its look (preview, symbol or dot), and over it an invisible
    // region of hit.tsx that takes the clicks and the middle-button drag. The same shape for
    // all keeps the held region alive while a drag swaps the looks beneath it.
    // Nothing in it shrinks, so the hovered name beside it cannot squeeze or shift it.
    const slotOf = (path: string, i: number) => {
      if (Client === undefined) {
        return (
          <Button key={'path-' + i} label={dotFor(path)} plain onPress={() => {
            $.clock.after(0, () => void open($, path))
          }} />
        )
      }
      const preview = previewOf(path, i)
      const look = preview ?? iconOf(path, i) ?? <Text key={'look-' + i}>{dotFor(path)}</Text>
      // No height or alignItems on the slot: a fixed height with the absolute hit region over it blew
      // the band up to an empty grey box in chats with paths (2026-12-02).
      return (
        <Box key={'slot-' + i} position="relative" flexShrink={0} marginLeft="xs" marginRight={preview === null ? 'xs' : undefined}>
          {look}
          <Box key={'over-' + i} position="absolute" top={0} left={0} right={0} bottom={0}>
            <Client key={'hit-' + i} module="./hit.tsx" props={{ path, label: ' ' }} width="100%" height="100%" />
          </Box>
        </Box>
      )
    }
    const pageOf = (isOlder: boolean, count: number) => {
      const region = isOlder ? PAGE_OLDER : PAGE_NEWER
      if (Svg === undefined || Client === undefined) {
        return (
          <Button key={region} label={isOlder ? '› ' + count : count + ' ‹'} plain dimColor onPress={() => {
            skipped = isOlder ? Math.min(skippedMax, skipped + 1) : Math.max(0, skipped - 1)
            void showBar($)
            $.ui.invalidate('ui.render')
          }} />
        )
      }
      return (
        <Box key={region} position="relative" flexShrink={0} marginLeft="xs" marginRight="xs">
          <Svg key={region + '-look'} source={pageArrow(isOlder, count)} alt={isOlder ? 'older paths' : 'newer paths'} width={16} height={22} />
          <Box key={region + '-over'} position="absolute" top={0} left={0} right={0} bottom={0}>
            <Client key={region + '-hit'} module="./hit.tsx" props={{ path: region, label: ' ' }} width="100%" height="100%" />
          </Box>
        </Box>
      )
    }
    const name = (copiedNote !== undefined || (hovered !== undefined && paths.includes(hovered)))
      ? (copiedNote ?? (hovered === undefined ? '' : nameOf(hovered)))
      : ''
    const leftOver = (e.props.bodyColumns ?? 200) - othersRoom() - (skipped > 0 ? PAGE_ROOM : 0) - (olderCount > 0 ? PAGE_ROOM : 0) - 3 -
      paths.reduce((sum, path) => sum + columnsOf(path), 0)
    // All the room left of the buttons, so the name starts at the band's left end; where that
    // is more than there is, the box shrinks to fit.
    // The thumb stands at the band's left end (when on, from 64 columns on): the name leaves it room.
    const thumbRoom = thumbFits(e.props.bodyColumns ?? 200) ? THUMB_ROOM : 0
    const nameWidth = Math.max(settings.textRoom, leftOver + 12 - thumbRoom)
    // The position bar: a thin grey track under the paths with a darker piece for the part shown, the newest
    // at the left. It shows only for a moment after a step.
    const isBar = Svg !== undefined && all.length > paths.length && (await $.clock.now()) < barUntil
    const barWidth = paths.reduce((sum, path) => sum + columnsOf(path), 0) * COLUMN_PIXELS
    const barSource = () => {
      const from = (barWidth * skipped) / all.length
      const width = Math.max(6, (barWidth * paths.length) / all.length)
      return '<svg xmlns="http://www.w3.org/2000/svg" width="' + barWidth + '" height="3" viewBox="0 0 ' + barWidth + ' 3">' +
        '<rect y="0.5" width="' + barWidth + '" height="2" rx="1" fill="#e2e2e2"/>' +
        '<rect x="' + Math.min(from, barWidth - width) + '" y="0" width="' + width + '" height="3" rx="1.5" fill="#7a7a7a"/></svg>'
    }
    const buttons = (
      <Box justifyContent="flex-end" alignItems="center">
        {/* The hovered name left of the buttons, as wide as the band has room for (the paths shown
            leave at least settings.textRoom); one line only, a long name cut in the middle. */}
        {name !== '' && (
          <Box key="hovered-name" width={nameWidth} flexShrink={1} minWidth={NAME_LEAST} marginRight="md">
            <Text dimColor wrap="truncate-middle">{name}</Text>
          </Box>
        )}
        {/* Page arrows: newer paths to the left (the newest stand left), older ones to the right, each with
            how many lie that way; shown only where there are some. */}
        {skipped > 0 && pageOf(false, skipped)}
        <Box key="paths" position="relative" flexShrink={0} alignItems="center">
          {paths.map(slotOf)}
          {isBar && (
            <Box key="bar" position="absolute" left={0} right={0} bottom={-5} alignItems="center" justifyContent="center">
              <Svg key="bar-look" source={barSource()} alt="position" width={barWidth} height={3} />
            </Box>
          )}
        </Box>
        {olderCount > 0 && pageOf(true, olderCount)}
      </Box>
    )
    if (e.props.hasSurvey) {
      return (
        <Box flexDirection="column">
          {buttons}
          {await next(e)}
        </Box>
      )
    }
    return handoffBand($, e, ui, buttons)
}
let bandLogged = false
