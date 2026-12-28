# Frontend architecture

The Go gateway renders HTML templates from `internal/server/templates/` and serves native JavaScript modules from `public/assets/` with no frontend build step. `internal/server/templates/index.html` provides the page shell and server-owned data attributes.

## Lifecycles

Page-lifetime listeners are registered once by `public/assets/app.js`. Replaceable session elements are rebound after in-app session navigation.

`app.js` coordinates session navigation, event polling, composer behavior, modal policy, status, and notifications. Feature modules own narrower lifecycles:

- `SidebarController` owns sidebar refreshes and replacement, the notifications of the replies and `gripi sudo` requests that they bring, and Pi's search for sessions, whose state it keeps across replacements.
- `ConversationController` owns viewport state, history loading, and scrolling.
- `CurrentSessionFindController` owns conversation find state and highlights.
- `LiveMessageParser` interprets Pi event and message shapes without touching the DOM.
- `LiveMessageRenderer` owns live message DOM state.
- `ServerMarkdownRenderer` owns cancellable server Markdown requests.
- `HermesPanelController` owns the Hermes panel and its tab on the page, and on the panel's own page the buttons that close it or open it in a window, and following the current conversation.
- `ScratchController` owns the scratch overlay, which shows the scratch session's page in a frame over the page and on its button whether Pi works there, and on that page the buttons and keys that hide the window, start a new session, saved or incognito, open a saved one from the page's list, or open the picker of the folder that it continues in.
- `VoiceCallController` owns the Hermes panel's voice button, the call view in the conversation's place, the call line with its controls, and the `VoiceConversation` they run.
- `SudoPromptController` shows the oldest `gripi sudo` request from the page or live events in the editor’s place. It displays the gateway’s auto-run deadline and sends explicit answers only. The gateway runs the countdown even without a page.
- `PcApprovalsController` owns the line above the editor that says, from the page's and the live events' requests, that a computer asks the user to approve a request of `gripi pc`, with its time left and Cancel.
- `WorkerController` owns what the page shows about the worker that runs the session, from the page's and the live events' worker state: the marks in the header and the editor's footer, the block that takes the editor's place while the session moves there or back, waits for another session to do so, or has lost the worker, and the notice about what its returns kept aside. It also sends the moves that the block shows.
- `WorkerPickerController` owns the dialogs that the command palette opens for a worker: picking one to run the session on, which says first what its private copy of the repository gets, and forwarding one of its ports.
- The access, gateway update, project select, and new-session form controllers own their respective timers and listeners.

Before replacing a session view, `app.js` resets controllers that hold session DOM or asynchronous work. After replacement, it binds the new elements before polling resumes.

## Rendering

Conversation messages have two rendering paths:

- `internal/server/templates/message.html` renders persisted history.
- `LiveMessageParser` and `LiveMessageRenderer` render newly received events.

Changes to message presentation or supported Pi event shapes must check both paths. Shared CSS classes and server-rendered semantics are covered by Go rendering tests; native Node tests exercise representative live shapes and persisted-message deduplication; the browser contract checks the integrated paths. Intentional live-only state includes streaming, optimistic, and temporary tool progress markers. While a reply or its thinking streams, `LiveMessageRenderer` shows only its finished Markdown blocks and the finished lines of an open code block (see `paragraph_streaming.js`), and `ConversationController` wipes each new block in and glides the view down to it.

## Testing

`mise run frontend-check` runs native Node tests for the browser modules and demo, then syntax-checks the JavaScript. These tests do not replace integrated DOM coverage: use `mise run test-go` for server-rendered HTML and routes, and `mise run e2e` for complete browser flows. See [testing](testing.md).
