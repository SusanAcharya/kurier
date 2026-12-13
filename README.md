# Kurier

A REST API client inside VS Code. No account and no login. Your requests are plain JSON files in your project, so they go into git with your code.

![Request editor with a JSON response](images/request.png)

## Why Kurier

- **Nothing to sign up for.** Install it and send a request. There is no account, no cloud, no trial.
- **Your data stays in your project.** Collections and environments are saved in a `.kurier/` folder. Commit it and your team gets the same requests with `git pull`.
- **Move from Thunder Client without logging in.** Kurier reads the data Thunder Client already saved on your computer and in your project. You do not need to export anything first.
- **Imports Postman collections** (v2.0 and v2.1) and environments.
- **No telemetry.** Kurier makes no network calls except the requests you send.

## Move from Thunder Client

1. Click the Kurier icon in the activity bar.
2. Click **Import from Thunder Client** (or run `Kurier: Import from Thunder Client` from the Command Palette).
3. Kurier lists the Thunder Client data it found, with a count of collections, requests and environments. Pick one.

Kurier looks in these places:

- Your project: `thunder-tests/`, `.vscode/thunder-tests/`, and the folder set in `thunder-client.workspaceRelativePath`.
- The extension storage of VS Code, VS Code Insiders, Cursor, Windsurf, VSCodium, Code OSS, Trae and Positron.
- Remote SSH and WSL server folders (`~/.vscode-server`, `~/.cursor-server` and others).

It reads the old `.db` files, the newer per-collection JSON files and Thunder Client export files. Folders, headers, auth, bodies, environments, tests and "set env var" steps come across. Encrypted secret values cannot be read, so Kurier tells you which ones to fill in again.

Have an export file instead? Run `Kurier: Import File` and pick it.

## Import from Postman

Export your collection from Postman as **Collection v2.1** (v2.0 works too), plus any environments. Then run `Kurier: Import Postman Collection or Environment`.

Postman runs JavaScript test scripts. Kurier does not. When importing, Kurier turns the most common snippets into checks: status code tests, response time tests, and `pm.environment.set("token", json.data.token)` style lines. After the import you get a list of anything it could not convert.

## Features

- **Methods:** GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS.
- **Body:** JSON (with a Format button that keeps your `{{variables}}`), text, XML, form URL-encoded, multipart with files, GraphQL, binary file.
- **Auth:** Bearer, Basic, API key (header or query). Set it on a collection or folder and requests inherit it.
- **Variables:** `{{baseUrl}}` in URLs, headers, auth and bodies. Global, collection and environment levels. Built-in values like `{{$guid}}`, `{{$timestamp}}` and `{{$randomInt}}`. Read OS environment variables with `{{process.env.NAME}}`.
- **Checks without scripts:** status, JSON path, header, body text, response time and size.
- **Save values from a response** into a variable, for example a login token. The next request can use `{{token}}`.
- **Response viewer:** pretty JSON with a filter (`json.data.items[0].id`), headers, cookies, image preview, open in an editor tab, save to file.
- **cURL:** paste a cURL command into the URL bar to import it. Copy any request as cURL.
- **Run a whole collection or folder** and see pass/fail in the output panel.
- **History** of the last 100 requests.
- **Export** a collection to Postman v2.1.
- Redirects, timeouts, cancel, gzip/brotli, cookies, self-signed certificates (setting).

![Checks and saved variables](images/tests.png)

## Environments and secrets

![Environment editor](images/environment.png)

Tick **private** on a variable to keep it out of git. Private values go in a `.local.json` file next to the environment, and Kurier adds it to `.kurier/.gitignore` for you. Everything else is shared with your team.

## Files on disk

```
.kurier/
  collections/acme-api.json
  environments/local.json
  environments/local.local.json   (private values, git-ignored)
  history.json                    (git-ignored)
  .gitignore
```

The files are formatted JSON, so diffs are readable and you can edit them by hand. Kurier picks up changes from git pulls and edits right away.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `kurier.dataFolder` | `.kurier` | Where data is saved, relative to the first workspace folder. |
| `kurier.timeout` | `30000` | Request timeout in milliseconds. `0` means none. |
| `kurier.followRedirects` | `true` | Follow HTTP redirects. |
| `kurier.strictSSL` | `true` | Check TLS certificates. Turn off for local self-signed servers. |
| `kurier.historyLimit` | `100` | How many requests to keep in history. |
| `kurier.saveHistoryToGit` | `false` | Commit history too. |

## Not there yet

So you know before you switch:

- No JavaScript pre-request or test scripts. Checks and saved variables cover the common cases.
- No OAuth 2.0 sign-in flow. Paste a token into Bearer auth for now.
- No Digest, NTLM or AWS Signature auth.
- No WebSocket, gRPC or Server-Sent Events.

If one of these blocks you, please [open an issue](https://github.com/SusanAcharya/kurier/issues). It helps decide what comes next.

## Works in

VS Code 1.85 or newer, and editors that use Open VSX: Cursor, Windsurf, VSCodium and others.

## Contributing

```
npm install
npm test          # unit tests
npm run test:e2e  # runs the extension inside VS Code
```

Kurier is not affiliated with Thunder Client or Postman. Their names are used only to describe the import feature.

## License

[MIT](LICENSE)
