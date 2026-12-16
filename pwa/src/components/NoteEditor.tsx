import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import type { Editor } from '@tiptap/react'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import StarterKit from '@tiptap/starter-kit'
import Image from '@tiptap/extension-image'
import TaskItem from '@tiptap/extension-task-item'
import TaskList from '@tiptap/extension-task-list'
import Placeholder from '@tiptap/extension-placeholder'
import Underline from '@tiptap/extension-underline'
import Highlight from '@tiptap/extension-highlight'
import { HashtagHighlight } from '../lib/hashtagHighlight'
import { Linkify } from '../lib/linkify'
import { Link, isSafeHref } from '../lib/link'
import { downscaleImage } from '../lib/imageResize'
import { outOfListsThen, toggleListKind } from '../lib/listCommands'
import { setPreviewsEnabled } from '../lib/linkPreview'
import { PdfEmbed } from '../lib/pdfEmbed'
import { ApiError, OfflineError, api } from '../lib/api'
import type { FolderOut, NoteOut, RevisionDetail } from '../lib/api'
import { LOCAL_ID_PREFIX, cacheNote, queueEdit } from '../lib/offline'
import {
  encryptBody,
  getSessionPassphrase,
  setSessionPassphrase,
} from '../lib/noteCrypto'
import HistoryDialog from './HistoryDialog'
import Icon from './Icon'

interface Props {
  note: NoteOut
  readOnly: boolean
  folders: FolderOut[]
  /** Existing tag names, for # autocomplete. */
  tagNames: string[]
  /** Called after every successful save so the list pane can refresh. */
  onSaved: (note: NoteOut) => void
  /** Lock-screen actions for locked notes. */
  onUnlockView?: () => void
  onLockView?: () => void
  /** Present when the current user may delete this note (owner, saved). */
  onDelete?: () => void
  /** Present only when the current user owns the note. */
  onShare?: () => void
  onBack: () => void
}

interface TagSuggestState {
  items: string[]
  query: string
  from: number
  left: number
  top: number
}

/** Upload image files and insert them at the current selection. Photos are
 * shrunk first (toolbar button, paste and drop alike) — see imageResize. */
async function uploadAndInsert(view: EditorView, files: File[]): Promise<void> {
  for (const file of files) {
    try {
      const uploaded = await api.uploadAttachment(await downscaleImage(file))
      const { schema } = view.state
      const node = schema.nodes.image.create({ src: uploaded.url })
      const tr = view.state.tr.replaceSelectionWith(node)
      // With nothing typeable after it (end of the note, or another image
      // next), ProseMirror leaves the new image itself selected — so the
      // next photo of a multi-pick, or the next keystroke, would REPLACE
      // it. Put the caret on a line after it instead.
      const sel = tr.selection
      if (sel instanceof NodeSelection && sel.node.type === node.type) {
        const after = sel.to
        if (!tr.doc.resolve(after).nodeAfter?.isTextblock) {
          tr.insert(after, schema.nodes.paragraph.create())
        }
        tr.setSelection(TextSelection.create(tr.doc, after + 1))
      }
      view.dispatch(tr.scrollIntoView())
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'Image upload failed')
    }
  }
}

function imageFiles(list: FileList | undefined | null): File[] {
  return Array.from(list ?? []).filter((f) => f.type.startsWith('image/'))
}

/** Reorder every checklist so unchecked items come first (iOS-style). */
function sortChecklists(editor: Editor) {
  const doc = editor.getJSON()
  let changed = false
  const walk = (node: { type?: string; content?: unknown[]; attrs?: unknown }) => {
    if (node.type === 'taskList' && Array.isArray(node.content)) {
      const items = node.content as { attrs?: { checked?: boolean } }[]
      const sorted = [...items].sort(
        (a, b) => Number(a.attrs?.checked === true) - Number(b.attrs?.checked === true),
      )
      if (JSON.stringify(sorted) !== JSON.stringify(items)) {
        node.content = sorted
        changed = true
      }
    }
    ;(node.content as { type?: string }[] | undefined)?.forEach(walk)
  }
  walk(doc)
  // emitUpdate=true → the reorder autosaves like any edit
  if (changed) editor.commands.setContent(doc, true)
}

const SAVE_DEBOUNCE_MS = 700

/** First line of the document = the note's title, like Apple Notes.
 * Skips non-text leading nodes (e.g. an image at the top of the note). */
function deriveTitle(editor: Editor): string {
  let title = ''
  editor.state.doc.forEach((node) => {
    if (!title) title = node.textContent.trim()
  })
  return title.slice(0, 400)
}

function ToolbarButton({
  label,
  title,
  isActive,
  onRun,
}: {
  label: ReactNode
  title: string
  isActive: () => boolean
  onRun: () => void
}) {
  // The parent's setTick re-render drives isActive re-evaluation.
  return (
    <button
      type="button"
      className={`tb-btn${isActive() ? ' active' : ''}`}
      title={title}
      aria-label={title}
      onMouseDown={(e) => e.preventDefault()} // keep focus in the editor
      onClick={onRun}
    >
      {label}
    </button>
  )
}

export default function NoteEditor({
  note,
  readOnly,
  folders,
  tagNames,
  onSaved,
  onUnlockView,
  onLockView,
  onDelete,
  onShare,
  onBack,
}: Props) {
  const [status, setStatus] = useState<
    'idle' | 'saving' | 'saved' | 'conflict' | 'offline'
  >('idle')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!moreOpen) return
    const dismiss = (e: Event) => {
      if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [moreOpen])
  // Reminder popover: datetime-local string while open, null when closed.
  const [reminderDraft, setReminderDraft] = useState<string | null>(null)
  // Notes created offline live under a local- id until the sync assigns one.
  const isLocal = note.id.startsWith(LOCAL_ID_PREFIX)
  // A locked note without decrypted content shows the lock screen instead
  // of the editor — content appears only after a deliberate "View Note".
  const isVeiled = note.locked && note.body == null
  const versionRef = useRef(note.version)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingRef = useRef(false)
  const inFlightRef = useRef(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  // Bump to force toolbar re-render on selection/content changes.
  const [, setTick] = useState(0)

  // --- Tag autocomplete: typing # suggests existing tags at the caret ---
  const [tagSuggest, setTagSuggest] = useState<TagSuggestState | null>(null)
  const tagNamesRef = useRef(tagNames)
  tagNamesRef.current = tagNames
  const tagSuggestRef = useRef<TagSuggestState | null>(null)
  tagSuggestRef.current = tagSuggest

  function computeTagSuggest(ed: Editor): TagSuggestState | null {
    const { state } = ed
    if (!state.selection.empty || !ed.isEditable) return null
    const $from = state.selection.$from
    if (!$from.parent.isTextblock) return null
    const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '￼')
    const m = /#([\w-]*)$/.exec(textBefore)
    if (!m) return null
    const query = m[1].toLowerCase()
    const items = tagNamesRef.current
      .filter((t) => t.toLowerCase().startsWith(query) && t.toLowerCase() !== query)
      .slice(0, 6)
    if (items.length === 0) return null
    const coords = ed.view.coordsAtPos(state.selection.from)
    return {
      items,
      query: m[1],
      from: state.selection.from - m[1].length,
      left: coords.left,
      top: coords.bottom + 4,
    }
  }

  const editor = useEditor({
    extensions: [
      StarterKit,
      Image,
      TaskList,
      TaskItem.configure({ nested: true }),
      Placeholder.configure({ placeholder: 'Start writing…' }),
      Underline,
      Highlight,
      HashtagHighlight,
      Linkify,
      Link,
      PdfEmbed,
    ],
    editorProps: {
      handleDOMEvents: {
        // Click an image → view it full size in a new tab.
        click: (_view, event) => {
          const target = event.target as HTMLElement
          const img = target.closest?.('img')
          if (img?.getAttribute('src')?.startsWith('/media/')) {
            window.open(img.getAttribute('src')!, '_blank', 'noopener')
            return true
          }
          // Click a stored link (e.g. an attached PDF) → open it. In an
          // editable view a click would otherwise just move the caret.
          // Scheme-checked: the mark's renderer already drops unsafe hrefs,
          // but the click handler must not be the weaker of the two.
          const href = target.closest?.('a[href]')?.getAttribute('href')
          if (href && isSafeHref(href)) {
            window.open(href, '_blank', 'noopener')
            return true
          }
          return false
        },
      },
      handleKeyDown: (_view, event) => {
        const suggest = tagSuggestRef.current
        if (!suggest) return false
        if (event.key === 'Escape') {
          setTagSuggest(null)
          return true
        }
        if (event.key === 'Tab') {
          applyTagSuggest(suggest.items[0])
          return true
        }
        return false
      },
      // Paste or drag an image straight into the note, like Apple Notes.
      handlePaste: (view, event) => {
        const files = imageFiles(event.clipboardData?.files)
        if (files.length === 0) return false
        event.preventDefault()
        void uploadAndInsert(view, files)
        return true
      },
      handleDrop: (view, event) => {
        const files = imageFiles(event.dataTransfer?.files)
        if (files.length === 0) return false
        event.preventDefault()
        void uploadAndInsert(view, files)
        return true
      },
    },
    editable: !readOnly,
    onSelectionUpdate: ({ editor }) => {
      setTick((t) => t + 1)
      setTagSuggest(computeTagSuggest(editor))
    },
    onTransaction: () => setTick((t) => t + 1),
    onBlur: () => {
      // Delay so a mousedown on a suggestion lands before the menu closes.
      setTimeout(() => setTagSuggest(null), 150)
    },
    onUpdate: ({ editor }) => {
      if (readOnly) return
      pendingRef.current = true
      setStatus('saving')
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => void save(editor), SAVE_DEBOUNCE_MS)
    },
  })

  /** Replace the partial #tag at the caret with the chosen tag name. */
  function applyTagSuggest(name: string) {
    const suggest = tagSuggestRef.current
    if (!editor || !suggest) return
    editor
      .chain()
      .focus()
      .insertContentAt(
        { from: suggest.from, to: suggest.from + suggest.query.length },
        `${name} `,
      )
      .run()
    setTagSuggest(null)
  }

  /** The wire form of the current content — ciphertext for locked notes. */
  async function outgoingContent(ed: Editor) {
    if (note.locked) {
      const pass = getSessionPassphrase()
      if (!pass) throw new Error('missing-passphrase')
      return {
        title: deriveTitle(ed),
        cipher_body: await encryptBody(ed.getJSON(), pass),
      }
    }
    return {
      title: deriveTitle(ed),
      body: ed.getJSON(),
      body_text: ed.getText({ blockSeparator: '\n' }),
    }
  }

  /** Persist the current content to the device and queue it for sync. */
  async function saveOffline(ed: Editor) {
    const content = await outgoingContent(ed)
    const local: NoteOut = {
      ...note,
      title: content.title,
      body: 'body' in content ? content.body : null,
      body_text: 'body_text' in content ? content.body_text! : '',
      cipher_body: 'cipher_body' in content ? content.cipher_body! : null,
      updated_at: new Date().toISOString(),
      version: versionRef.current,
    }
    await cacheNote(local)
    // Local creations already have a queued create op carrying the content.
    if (!isLocal) await queueEdit(note.id, versionRef.current)
    setStatus('offline')
    // Hand back the decrypted body for React state so editing continues.
    onSaved(note.locked ? { ...local, body: ed.getJSON() } : local)
  }

  async function save(ed: Editor) {
    if (!pendingRef.current) return
    // One request in flight per note. A second debounce firing while the
    // first is still on the wire used to send the same base_version twice
    // and turn our own autosave into a 409 against ourselves. Leave the
    // dirty flag set; the in-flight save re-runs when it finishes.
    if (inFlightRef.current) return
    pendingRef.current = false
    if (isLocal) {
      // Born offline — stays device-local until the sync engine creates it.
      await saveOffline(ed)
      return
    }
    inFlightRef.current = true
    try {
      const updated = await api.updateNote(note.id, {
        base_version: versionRef.current,
        ...(await outgoingContent(ed)),
      })
      versionRef.current = updated.version
      setStatus('saved')
      onSaved(updated)
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // Edited elsewhere. Same policy as the offline sync engine: rebase
        // onto the server's version and re-send OUR text (last writer wins,
        // theirs stays in history). The old behaviour replaced the editor
        // with the server copy and reported "saved" — the words the person
        // was typing simply vanished.
        setStatus('conflict')
        try {
          const fresh = await api.getNote(note.id)
          versionRef.current = fresh.version
          const updated = await api.updateNote(note.id, {
            base_version: fresh.version,
            ...(await outgoingContent(ed)),
          })
          versionRef.current = updated.version
          setStatus('saved')
          onSaved(updated)
        } catch {
          // Still can't land it — keep the text safe on this device.
          await saveOffline(ed)
        }
      } else if (err instanceof OfflineError) {
        // Server unreachable — the note is safe on this device.
        await saveOffline(ed)
      } else {
        // Any other failure: the content must not evaporate with the
        // request. Park it locally; the sync engine retries and surfaces
        // a permanent rejection instead of silently going idle.
        await saveOffline(ed)
      }
    } finally {
      inFlightRef.current = false
      // Typing continued during the request → send the newer content now.
      if (pendingRef.current) void save(ed)
    }
  }

  /** Lock this note: encrypted with your ACCOUNT password, client-side —
   * the server only ever stores ciphertext. */
  async function lockNote() {
    if (!editor) return
    let pass = getSessionPassphrase()
    if (!pass) {
      pass = window.prompt(
        'Enter your account password to lock this note.\n\n' +
          'The note is encrypted with it on this device — the server ' +
          'cannot read it. (If your password is ever reset by an admin, ' +
          'locked notes need the old password.) The title stays visible.',
      )
      if (!pass) return
      try {
        await api.verifyPassword(pass)
      } catch {
        window.alert('That does not match your account password — the note was not locked.')
        return
      }
    }
    try {
      const cipher = await encryptBody(editor.getJSON(), pass)
      const updated = await api.updateNote(note.id, {
        base_version: versionRef.current,
        locked: true,
        cipher_body: cipher,
        title: deriveTitle(editor),
      })
      setSessionPassphrase(pass)
      versionRef.current = updated.version
      onSaved(updated)
      setStatus('saved')
    } catch (err) {
      window.alert(
        err instanceof OfflineError
          ? 'Locking needs a connection to the server.'
          : err instanceof Error
            ? err.message
            : 'Could not lock the note',
      )
    }
  }

  /** Remove the lock: the decrypted content goes back to the server. */
  async function unlockNote() {
    if (!editor) return
    if (
      !window.confirm(
        'Remove the lock? The note becomes a normal note again — searchable and shareable.',
      )
    )
      return
    try {
      const updated = await api.updateNote(note.id, {
        base_version: versionRef.current,
        locked: false,
        title: deriveTitle(editor),
        body: editor.getJSON(),
        body_text: editor.getText({ blockSeparator: '\n' }),
      })
      versionRef.current = updated.version
      onSaved(updated)
      setStatus('saved')
    } catch (err) {
      window.alert(
        err instanceof OfflineError
          ? 'Unlocking needs a connection to the server.'
          : err instanceof Error
            ? err.message
            : 'Could not unlock the note',
      )
    }
  }

  /** Open the reminder popover pre-filled with the current (or a sane
   * default) time, as a datetime-local string in the device's zone. */
  function openReminder() {
    const base = note.remind_at ? new Date(note.remind_at) : new Date(Date.now() + 3600_000)
    const local = new Date(base.getTime() - base.getTimezoneOffset() * 60_000)
    setReminderDraft(local.toISOString().slice(0, 16))
  }

  async function saveReminder(value: string | null) {
    setReminderDraft(null)
    try {
      const updated = await api.updateNote(note.id, {
        base_version: versionRef.current,
        remind_at: value ? new Date(value).toISOString() : null,
      })
      versionRef.current = updated.version
      onSaved(updated)
    } catch (err) {
      window.alert(
        err instanceof OfflineError
          ? 'Reminders need a connection to the server.'
          : err instanceof Error
            ? err.message
            : 'Could not set the reminder',
      )
    }
  }

  async function moveToFolder(folderId: string) {
    try {
      const updated = await api.updateNote(note.id, {
        base_version: versionRef.current,
        folder_id: folderId,
      })
      versionRef.current = updated.version
      onSaved(updated)
    } catch (err) {
      window.alert(
        err instanceof OfflineError
          ? 'Moving notes needs a connection to the server.'
          : err instanceof Error
            ? err.message
            : 'Move failed',
      )
    }
  }

  // Load content when switching notes; flush any pending save for the old
  // one. Also re-runs when a locked note is unveiled ("View Note") or
  // veiled again ("Lock Now") — but NOT on ordinary body updates, so the
  // caret never jumps mid-typing.
  useEffect(() => {
    if (!editor) return
    versionRef.current = note.version
    if (timerRef.current) clearTimeout(timerRef.current)
    // Locked note: no server-side link unfurls for its (encrypted) content.
    setPreviewsEnabled(!note.locked)
    // emitUpdate=false: loading a note must not fire onUpdate and autosave.
    editor.commands.setContent(isVeiled ? '' : ((note.body as object) ?? ''), false)
    editor.setEditable(!readOnly && !isVeiled, false) // no phantom onUpdate
    pendingRef.current = false
    setTagSuggest(null)
    setStatus('idle')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.id, editor, readOnly, isVeiled])

  // The note changed OUTSIDE this editor (e.g. a tag rename rewrote it):
  // our own saves move versionRef forward before onSaved, so a version we
  // don't recognize means fresher content arrived — load it.
  useEffect(() => {
    if (!editor || isVeiled || note.version === versionRef.current) return
    versionRef.current = note.version
    if (timerRef.current) clearTimeout(timerRef.current)
    pendingRef.current = false
    editor.commands.setContent((note.body as object) ?? '', false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.version, editor])

  // Flush pending edits when the tab hides (PWA lifecycle).
  useEffect(() => {
    const flush = () => {
      if (editor && pendingRef.current) void save(editor)
    }
    window.addEventListener('visibilitychange', flush)
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('visibilitychange', flush)
      window.removeEventListener('pagehide', flush)
      flush()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, note.id])

  if (!editor) return <div className="pane pane-editor" />

  const createdLine = new Date(note.created_at).toLocaleDateString(undefined, {
    dateStyle: 'long',
  })
  const editedLine = new Date(note.updated_at).toLocaleString(undefined, {
    dateStyle: 'long',
    timeStyle: 'short',
  })
  // Show the creation date, plus "Edited …" only once the note has actually
  // been changed after creation (a fresh note shows just its origin date).
  const wasEdited =
    new Date(note.updated_at).getTime() - new Date(note.created_at).getTime() > 60_000

  // Locked + not yet viewed → lock screen, like iOS. Only the title shows.
  if (isVeiled) {
    return (
      <div className="pane pane-editor">
        <div className="editor-toolbar">
          <button className="back-btn" onClick={onBack}>
            ‹ Notes
          </button>
        </div>
        <div className="lock-screen">
          <div className="lock-screen-glyph">
            <Icon name="lock" size={44} strokeWidth={1.5} />
          </div>
          <h2>{note.title || 'Locked note'}</h2>
          <p>This note is locked.</p>
          <button
            type="button"
            className="lock-screen-view"
            onClick={() => onUnlockView?.()}
          >
            View Note
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="pane pane-editor">
      <div className="editor-toolbar">
        <button
          className="back-btn"
          onClick={() =>
            void (async () => {
              // Flush the debounced save first so the list the user lands
              // on already contains this edit (cache included, offline).
              if (timerRef.current) clearTimeout(timerRef.current)
              if (pendingRef.current) await save(editor)
              onBack()
            })()
          }
        >
          ‹ Notes
        </button>
        {note.role === 'owner' && !isLocal && folders.length > 0 && (
          <select
            className="folder-select"
            aria-label="Move to folder"
            title="Move to folder"
            value={note.folder_id}
            onChange={(e) => void moveToFolder(e.target.value)}
          >
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        )}
        <span
          className={`save-status${status === 'conflict' || status === 'offline' ? ' wide' : ''}`}
          role="status"
        >
          {status === 'saving' && 'Saving…'}
          {status === 'saved' && 'Saved'}
          {status === 'conflict' && 'Updated elsewhere — reloading'}
          {status === 'offline' && 'Saved on this device — will sync'}
        </span>
        <span className="spacer" />
        {note.role === 'owner' && !isLocal && !readOnly && !note.locked && (
          <button
            type="button"
            className="tb-btn"
            title="Lock this note (encrypted)"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              void lockNote()
            }}
          >
            <Icon name="unlock" size={16} />
          </button>
        )}
        {note.locked && (
          <button
            type="button"
            className="tb-btn active"
            title="Lock now — hide the content again"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              void (async () => {
                // Flush any in-flight edit before dropping the plaintext.
                if (pendingRef.current) await save(editor)
                onLockView?.()
              })()
            }}
          >
            <Icon name="lock" size={16} />
          </button>
        )}
        {onShare && (
          <button
            type="button"
            className="tb-btn"
            title="Share this note"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onShare()
            }}
          >
            <Icon name="users" size={16} />
            <span className="share-label">Share</span>
          </button>
        )}
        <div
          ref={moreRef}
          className="more-tools"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && moreOpen) {
              setMoreOpen(false)
              moreRef.current?.querySelector('button')?.focus()
            }
          }}
        >
          <button
            type="button"
            className="tb-btn more-toggle"
            aria-label="More note actions"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen(!moreOpen)}
          >
            <Icon name="more" />
          </button>
          <div className="extra-actions" onClick={() => setMoreOpen(false)}>
            <button
              type="button"
              className="tb-btn"
              title="Print note"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                window.print()
              }}
            >
              <Icon name="printer" size={16} />
              <span>Print note</span>
            </button>
            {note.role === 'owner' && !isLocal && !readOnly && (
              <button
                type="button"
                className={`tb-btn${note.remind_at ? ' active' : ''}`}
                title={note.remind_at ? 'Change or clear reminder' : 'Remind me'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (reminderDraft === null) openReminder()
                  else setReminderDraft(null)
                }}
              >
                <Icon name="bell" size={16} filled={!!note.remind_at} />
                <span>{note.remind_at ? 'Change reminder' : 'Remind me'}</span>
              </button>
            )}
            {!isLocal && !note.locked && (
              <button
                type="button"
                className="tb-btn"
                title="Edit history"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setHistoryOpen(true)
                }}
              >
                <Icon name="clock" size={16} />
                <span>Edit history</span>
              </button>
            )}
            {note.role === 'owner' && !isLocal && !readOnly && note.locked && (
              <button
                type="button"
                className="tb-btn"
                title="Remove lock — make this a normal note again"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  void unlockNote()
                }}
              >
                <Icon name="unlock" size={16} /> Remove Lock
              </button>
            )}
            {onDelete && (
              <button
                type="button"
                className="tb-btn delete-action"
                title="Delete note"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onDelete()
                }}
              >
                <Icon name="trash" size={16} />
                <span>Delete note</span>
              </button>
            )}
          </div>
        </div>
      </div>
      {!readOnly && (
        <div className="editor-toolbar format-tools" role="group" aria-label="Formatting">
          <ToolbarButton
            label={<strong>B</strong>}
            title="Bold"
            isActive={() => editor.isActive('bold')}
            onRun={() => editor.chain().focus().toggleBold().run()}
          />
          <ToolbarButton
            label={<em>I</em>}
            title="Italic"
            isActive={() => editor.isActive('italic')}
            onRun={() => editor.chain().focus().toggleItalic().run()}
          />
          <ToolbarButton
            label={<u>U</u>}
            title="Underline"
            isActive={() => editor.isActive('underline')}
            onRun={() => editor.chain().focus().toggleUnderline().run()}
          />
          <ToolbarButton
            label={<s>S</s>}
            title="Strikethrough"
            isActive={() => editor.isActive('strike')}
            onRun={() => editor.chain().focus().toggleStrike().run()}
          />
          <ToolbarButton
            label={<Icon name="pen" size={16} />}
            title="Highlight"
            isActive={() => editor.isActive('highlight')}
            onRun={() => editor.chain().focus().toggleHighlight().run()}
          />
          {/* Back to plain text: strips bold/italic/underline/strike/
              highlight/code from the selection (and from what you type
              next). Links are deliberately kept — un-linking an attached
              file would orphan it — and block type (lists, headings) has
              its own buttons, same as the iOS eraser. */}
          <ToolbarButton
            label={<Icon name="eraser" size={16} />}
            title="Clear formatting"
            isActive={() => false}
            onRun={() =>
              editor
                .chain()
                .focus()
                .unsetBold()
                .unsetItalic()
                .unsetUnderline()
                .unsetStrike()
                .unsetHighlight()
                .unsetCode()
                .run()
            }
          />
          <span className="tool-divider" aria-hidden="true" />
          <ToolbarButton
            label="H1"
            title="Heading"
            isActive={() => editor.isActive('heading', { level: 1 })}
            onRun={() => outOfListsThen(editor, (c) => c.toggleHeading({ level: 1 }))}
          />
          <ToolbarButton
            label="H2"
            title="Subheading"
            isActive={() => editor.isActive('heading', { level: 2 })}
            onRun={() => outOfListsThen(editor, (c) => c.toggleHeading({ level: 2 }))}
          />
          <span className="tool-divider" aria-hidden="true" />
          <ToolbarButton
            label={<Icon name="rows" size={16} />}
            title="Bulleted list"
            isActive={() => editor.isActive('bulletList')}
            onRun={() => toggleListKind(editor, 'bulletList')}
          />
          <ToolbarButton
            label="1."
            title="Numbered list"
            isActive={() => editor.isActive('orderedList')}
            onRun={() => toggleListKind(editor, 'orderedList')}
          />
          <ToolbarButton
            label={<Icon name="check-square" size={16} />}
            title="Checklist"
            isActive={() => editor.isActive('taskList')}
            onRun={() => toggleListKind(editor, 'taskList')}
          />
          {/* Nesting on a phone: no Tab key there, so the toolbar has to
              offer it. Works on whichever list item the caret is in. */}
          <ToolbarButton
            label={<Icon name="indent" size={16} />}
            title="Indent (nest under the item above)"
            isActive={() => false}
            onRun={() =>
              editor.chain().focus().sinkListItem('listItem').run() ||
              editor.chain().focus().sinkListItem('taskItem').run()
            }
          />
          <ToolbarButton
            label={<Icon name="outdent" size={16} />}
            title="Outdent"
            isActive={() => false}
            onRun={() =>
              editor.chain().focus().liftListItem('listItem').run() ||
              editor.chain().focus().liftListItem('taskItem').run()
            }
          />
          <ToolbarButton
            label="❝"
            title="Block quote"
            isActive={() => editor.isActive('blockquote')}
            onRun={() => outOfListsThen(editor, (c) => c.toggleBlockquote())}
          />
          <ToolbarButton
            label={<Icon name="checks-down" size={16} />}
            title="Move checked items to bottom"
            isActive={() => false}
            onRun={() => sortChecklists(editor)}
          />
          <span className="tool-divider" aria-hidden="true" />
          <button
            type="button"
            className="tb-btn"
            title="Insert photo"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              fileInputRef.current?.click()
            }}
          >
            <Icon name="image" size={16} />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              const files = imageFiles(e.target.files)
              if (files.length && editor) void uploadAndInsert(editor.view, files)
              e.target.value = ''
            }}
          />
          <span className="tool-divider" aria-hidden="true" />
          <ToolbarButton
            label={<Icon name="undo" size={16} />}
            title="Undo"
            isActive={() => false}
            onRun={() => editor.chain().focus().undo().run()}
          />
          <ToolbarButton
            label={<Icon name="redo" size={16} />}
            title="Redo"
            isActive={() => false}
            onRun={() => editor.chain().focus().redo().run()}
          />
        </div>
      )}
      {reminderDraft !== null && (
        <div className="reminder-pop">
          <label>
            Remind me at{' '}
            <input
              type="datetime-local"
              value={reminderDraft}
              onChange={(e) => setReminderDraft(e.target.value)}
            />
          </label>
          <button
            className="btn-primary"
            onClick={() => void saveReminder(reminderDraft)}
          >
            Set
          </button>
          {note.remind_at && (
            <button className="reminder-clear" onClick={() => void saveReminder(null)}>
              Clear
            </button>
          )}
        </div>
      )}
      <div className="editor-scroll">
        <div className="editor-meta">
          Created {createdLine}
          {wasEdited && <> · Edited {editedLine}</>}
          {note.remind_at && (
            <>
              {' '}
              · Reminder{' '}
              {new Date(note.remind_at).toLocaleString(undefined, {
                dateStyle: 'medium',
                timeStyle: 'short',
              })}
            </>
          )}
        </div>
        <EditorContent editor={editor} className="tiptap-wrapper" />
      </div>
      {tagSuggest && !readOnly && (
        <div
          className="tag-suggest"
          style={{ left: tagSuggest.left, top: tagSuggest.top }}
        >
          {tagSuggest.items.map((t) => (
            <button
              key={t}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault()
                applyTagSuggest(t)
              }}
            >
              #{t}
            </button>
          ))}
        </div>
      )}
      {historyOpen && (
        <HistoryDialog
          noteId={note.id}
          onRestore={
            readOnly
              ? undefined
              : (rev: RevisionDetail) => {
                  // Load the old content and let autosave persist it — the
                  // restore itself becomes a new history entry. `true` =
                  // emit an update: without it setContent is silent, so
                  // autosave never fired and the restore was lost on the
                  // next navigation.
                  editor.commands.setContent((rev.body as object) ?? rev.body_text, true)
                }
          }
          onClose={() => setHistoryOpen(false)}
        />
      )}
    </div>
  )
}
