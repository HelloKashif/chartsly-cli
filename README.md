# @chartsly/cli

Render images and charts from your terminal, and keep your templates as files in git.

```sh
npm install -g @chartsly/cli      # or: npx @chartsly/cli
chartsly auth login               # approve the CLI in your browser
```

## Sign in

`chartsly auth login` opens chartsly.com in your browser. Approve the CLI for one of your teams and you are signed in. The sign-in is kept in `~/.config/chartsly/auth.json` (`%APPDATA%\chartsly` on Windows), readable only by you, and renews itself.

```sh
chartsly auth status              # which team, and how you are signed in
chartsly auth logout
chartsly auth login --with-token < key.txt   # a machine with no browser: an API key instead
```

In CI, set `CHARTSLY_API_KEY` ([make a key](https://chartsly.com/app/keys)). It is used before a sign-in, and `--api-key` before both.

## Your account

```sh
chartsly templates list
chartsly charts list
chartsly renders list --status failed --limit 50
chartsly renders get rnd_01… --wait
```

## Render a template

```sh
chartsly render open-graph-image --set title="Launch week" --set title.color=#fde047 -o og.png
```

`--set layer=value` sets a layer's main property; `--set layer.property=value` sets any other. The file type comes from `-o`, or `--format`. Add `--scale 2` for a sharper picture, and `--open` to see it as soon as it is saved.

`render` waits for the picture (`--wait`, the default). `--no-wait` prints the render's ID at once; `chartsly renders get <id> --wait` picks it up later.

## Chart a CSV

```sh
chartsly chart signups.csv --type line --title "Signups" -o signups.png
cat sales.csv | chartsly chart --type bar --format svg -o sales.svg
```

The first column holds the labels, every other column is a series. Signed out, it draws through the keyless chart URL, so you can try it before you sign up.

## Templates as code

```sh
chartsly templates pull --dir templates      # one JSON file per template: settings and layers
git add templates && git commit
chartsly templates push templates --dry-run  # shows what would change
chartsly templates push templates            # makes your account match the files
```

A file with no `id` becomes a new template, and the file then holds its id. `--prune` also deletes layers the file lacks.

## A page's own OG image

```sh
chartsly og https://example.com/blog/post --template rec_01…
# https://chartsly.com/api/og?template=rec_01…&url=https%3A%2F%2Fexample.com%2Fblog%2Fpost
```

Put that address in `<meta property="og:image">`. The page's title, description and icon go on the template's `title`, `description` and `favicon` layers.

`--json` prints machine-readable output on every command. Docs: [chartsly.com/docs/sdks](https://chartsly.com/docs/sdks) · The client it is built on: [`chartsly`](https://github.com/HelloKashif/chartsly-js)

MIT licensed.
