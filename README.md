# Study · lean AnythingLLM adaptation

Local, single-computer prototype for document discussion. Use test material and fictitious accounts. This is a separate build with a new database. It cannot open an existing AnythingLLM installation.

## Run

Install Node.js 24 LTS with npm. Extract the whole ZIP to a writable directory. Windows users can double-click Start-Windows.cmd. Alternatively open a terminal in the folder with package.json and run the following commands.

```sh
npm ci --omit=dev
npm start
```

The first install needs internet access. Visit http://127.0.0.1:3001 in a browser on the same computer. Keep the terminal open. Stop with Ctrl+C. Subsequent starts only need npm start. No Docker, separate collector service or database setup required.

## Try it in two minutes

1. Create the first administrator account. Pick a password of at least 10 characters. There is no password reset. The first user to complete setup is the administrator.
2. Create a workspace called Physics. Select Add documents and upload tests/files/example.pdf.
3. Ask “What does the prism do?” In Document search mode the app shows matching passages. Select Sources and the filename to inspect the passage. Refresh to see saved citations.
4. In Users & roles create a student. Use Members to add them to Physics. Sign in as that student in a private window. The student can query shared files and sees only their own history.
5. Open Settings to rename the workspace or select a model and temperature. Changes affect all members.

## Response modes

- Document search runs on the computer with SQLite FTS5. It retrieves up to four chunks by keyword and prefix matching. It returns excerpts. It does not generate answers or use embeddings.
- Ollama streams model output. Install and start Ollama, download a chat model and enter the exact installed model name from ollama list. The default endpoint is http://127.0.0.1:11434. Use a locally installed model for offline generation.
- OpenAI streams from the chat completions endpoint. Set OPENAI_API_KEY in a local .env file next to package.json, restart and enter a model your account can use that supports temperature and chat completions. Requests may incur charges. The question, up to three previous turns and relevant document passages go to the provider. This can include material from before a mode change. Do not enable cloud mode for sensitive content. No model or API key is bundled.

The Sources button shows retrieved passages provided to the model. The model can misattribute or invent references. Check the text. Uploaded TXT, Markdown, DOCX and text PDFs are limited to 8 MB and 1.5 million extracted characters. PDF limit is 300 pages. No OCR. Temporary originals are discarded after parsing. Deleting a file removes it from future search. Existing chats retain excerpts until cleared. Clear history to prevent recent replies being sent again.

## Access and storage

Administrators manage accounts and all workspaces. Teachers manage their own workspaces. Students and invited teachers can read and chat in assigned workspaces. Only owners and administrators can upload, delete documents, change membership and configure models. Conversations are per user and workspace. Up to 100 recent turns are displayed. Revocation blocks new requests. Shared workstations should use separate browser profiles and sign out.

The local SQLite database under data/ contains extracted text and chats in plaintext. Protect that directory and .env. Passwords use salted scrypt. Sessions expire after eight hours. Stop the server before copying data/ for backup. Optional environment variables are PORT, DATA_DIR and OLLAMA_URL. The server binds only to 127.0.0.1. This prototype has no school-wide deployment, content moderation, safeguarding workflow, malware scanning or production identity integration. Do not expose it on a network or use real pupil data without a separate security and privacy review.

## Development

```sh
npm ci
npm run build
npm test
npm start
```

The production UI is in frontend/dist. Rebuild after editing React. The integration suite uses temporary data, a simulated Ollama server and a simulated OpenAI stream. No live provider or paid calls are used. Tests include sign-in, role restrictions, uploads in four formats, retrieval, deletion, revoked access, session and citation persistence, and streaming.

## Source

Adapted from Mintplex Labs AnythingLLM commit 4b3ac34aff7b296d3137e6830d3ab6986c3caa2e, https://github.com/Mintplex-Labs/anything-llm . The original MIT notice is in LICENSE. TERMS_SELF_HOSTED.md is upstream reference material describing the original product.

The active source tree was assembled from the verified 282-file selection. The collector dispatch, text decoders, DOCX processing, PDF page extraction, text splitter, citation components, mobile and desktop source panels, modal and password input derive from that selection. The app shell, styling, server routes, session management, SQLite schema, retrieval and provider integration were rewritten. There is no dependency on the remaining source selection. The reduced implementation uses a worker thread for parsing, SQLite full-text ranking in place of LanceDB and Prisma, and a single server for both UI and API.
