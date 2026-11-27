# Chicago Rooftop Bars & Speakeasies

A guide to Chicago's best rooftop bars and speakeasies, plus **Ask the Host**: a talking avatar (built from a photo) that answers visitors' questions using Claude.

## Run it locally

You need [Node.js](https://nodejs.org) 20.12 or newer and an Anthropic API key.

```bash
npm install
cp .env.example .env      # then paste your key into .env
npm start
```

Open http://localhost:3000 for the site and http://localhost:3000/avatar/ for the avatar.

## How the avatar works

- **Face:** `avatar/face.jpg` is drawn on a canvas. The jaw drops, the eyes blink, and the head sways a little. The face positions are set in the `FACE` block at the top of `avatar/avatar.js`. Update them if you change the photo.
- **Brain:** `server.js` sends the conversation to Claude and streams the reply back. Your API key stays on the server. The system prompt includes the venues listed in `index.html`, so the host recommends the spots on the site.
- **Voice:** the browser's built-in text-to-speech reads each sentence as it arrives. Visitors can pick a voice, speed and pitch with the gear button.
- **Microphone:** in Chrome, Edge and Safari, visitors can tap the mic and ask out loud.

## Deploying

This needs a host that runs Node, such as Render, Railway, Fly.io or a VPS, because the server keeps your API key secret. GitHub Pages can't run it. Set `ANTHROPIC_API_KEY` in the host's environment settings and use `npm start` as the start command.
