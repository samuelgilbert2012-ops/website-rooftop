// Talking avatar: animates a single photo (jaw, blinks, head sway),
// speaks Claude's replies with the browser's voice, and listens by mic.

(function () {
    'use strict';

    // ------------------------------------------------------------------
    // Face landmarks, in pixels of face.jpg (720 x 900).
    // If you swap the photo, update these to match the new face.
    // ------------------------------------------------------------------
    const FACE = {
        src: 'face.jpg',
        width: 720,
        height: 900,
        mouth: { x: 370, y: 632, width: 140 },      // centre of the lip line + mouth width
        jaw: { x: 372, y: 700, rx: 200, ry: 160 },  // area that drops when the mouth opens
        maxDrop: 20,                                // how far the jaw opens (px)
        eyes: [
            { x: 275, y: 398, w: 76, h: 32 },
            { x: 452, y: 395, w: 76, h: 32 },
        ],
    };

    const GREETING = "Hey there, welcome! Looking for a rooftop with a view or a hidden speakeasy tonight? Ask me anything.";

    // ------------------------------------------------------------------
    // DOM
    // ------------------------------------------------------------------
    const canvas = document.getElementById('avatar');
    const ctx = canvas.getContext('2d');
    const frame = canvas.parentElement;
    const statusEl = document.getElementById('status');
    const logEl = document.getElementById('log');
    const form = document.getElementById('form');
    const input = document.getElementById('input');
    const sendBtn = form.querySelector('.send');
    const micBtn = document.getElementById('micBtn');
    const suggestions = document.getElementById('suggestions');
    const settings = document.getElementById('settings');
    const voiceSelect = document.getElementById('voiceSelect');
    const rateInput = document.getElementById('rate');
    const pitchInput = document.getElementById('pitch');
    const mutedInput = document.getElementById('muted');

    // ------------------------------------------------------------------
    // Small storage helpers (may be blocked in private windows)
    // ------------------------------------------------------------------
    const store = {
        get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
        set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
    };

    // ==================================================================
    // 1. RENDERING
    // ==================================================================
    const img = new Image();
    const jawCanvas = document.createElement('canvas');
    jawCanvas.width = FACE.width;
    jawCanvas.height = FACE.height;
    const jctx = jawCanvas.getContext('2d');

    const face = {
        open: 0,        // 0 = closed, 1 = fully open
        openTarget: 0,
        wide: 1,        // mouth width multiplier
        blink: [0, 0],
    };

    function drawJaw(drop) {
        const { mouth, jaw } = FACE;
        const fadeStart = jaw.y + jaw.ry * 0.15;
        const fadeEnd = jaw.y + jaw.ry * 0.9;
        const shift = (y) => {
            if (y <= fadeStart) return drop;
            if (y >= fadeEnd) return 0;
            const t = (y - fadeStart) / (fadeEnd - fadeStart);
            return drop * (0.5 + 0.5 * Math.cos(t * Math.PI));
        };

        jctx.globalCompositeOperation = 'source-over';
        jctx.clearRect(0, 0, FACE.width, FACE.height);

        // Copy the lower face in thin strips, each pushed down a little less
        // the further it is from the mouth, so the chin drops and the neck stays.
        const step = 3;
        const left = jaw.x - jaw.rx;
        const w = jaw.rx * 2;
        for (let y = mouth.y; y < fadeEnd; y += step) {
            const y0 = y + shift(y);
            const y1 = y + step + shift(y + step);
            jctx.drawImage(img, left, y, w, step, left, y0, w, y1 - y0 + 0.5);
        }

        // Feather the edges so the moved part blends into the cheeks.
        jctx.globalCompositeOperation = 'destination-in';
        jctx.save();
        jctx.translate(jaw.x, jaw.y);
        jctx.scale(1, jaw.ry / jaw.rx);
        const g = jctx.createRadialGradient(0, 0, 0, 0, 0, jaw.rx);
        g.addColorStop(0, 'rgba(0,0,0,1)');
        g.addColorStop(0.62, 'rgba(0,0,0,1)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        jctx.fillStyle = g;
        jctx.fillRect(-jaw.rx, -jaw.rx, jaw.rx * 2, jaw.rx * 2);
        jctx.restore();
        jctx.globalCompositeOperation = 'source-over';
    }

    function drawMouthInterior(drop) {
        const { mouth } = FACE;
        const hw = (mouth.width / 2) * (0.9 - 0.08 * face.open) * face.wide;
        const left = mouth.x - hw, right = mouth.x + hw;
        const cornerY = mouth.y + drop * 0.2;
        const topY = mouth.y - drop * 0.25;       // upper lip lifts a little
        const bottomY = mouth.y + drop * 1.9;     // curve control point; the jaw layer covers the rest

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(left, cornerY);
        ctx.quadraticCurveTo(mouth.x, topY, right, cornerY);
        ctx.quadraticCurveTo(mouth.x, bottomY, left, cornerY);
        ctx.closePath();
        ctx.filter = 'blur(1.2px)';
        const g = ctx.createRadialGradient(mouth.x, mouth.y + drop * 0.6, 1, mouth.x, mouth.y + drop * 0.4, hw);
        g.addColorStop(0, '#140606');
        g.addColorStop(0.6, '#2b0e0c');
        g.addColorStop(1, '#5a2a24');
        ctx.fillStyle = g;
        ctx.fill();
        ctx.filter = 'none';
        ctx.clip();

        // A soft hint of upper teeth and tongue once the mouth is open enough
        if (face.open > 0.35) {
            const a = Math.min(1, (face.open - 0.35) * 2);
            ctx.fillStyle = `rgba(215, 200, 185, ${0.32 * a})`;
            ctx.beginPath();
            ctx.ellipse(mouth.x, topY + drop * 0.12, hw * 0.55, drop * 0.2, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = `rgba(140, 55, 55, ${0.45 * a})`;
            ctx.beginPath();
            ctx.ellipse(mouth.x, mouth.y + drop * 0.95, hw * 0.5, drop * 0.3, 0, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.restore();
    }

    function drawEyelids() {
        FACE.eyes.forEach((eye, i) => {
            const b = face.blink[i];
            if (b < 0.02) return;
            const top = eye.y - eye.h / 2 - 4;
            const fullH = eye.h + 8;
            const lidH = fullH * b;

            ctx.save();
            ctx.beginPath();
            ctx.ellipse(eye.x, eye.y, eye.w / 2 + 6, eye.h / 2 + 6, 0, 0, Math.PI * 2);
            ctx.clip();
            // Stretch the skin just above the eye down over it, like a lid.
            const srcH = 16;
            ctx.drawImage(img, eye.x - eye.w / 2 - 8, top - srcH, eye.w + 16, srcH,
                eye.x - eye.w / 2 - 8, top, eye.w + 16, lidH);
            // Lash line
            ctx.strokeStyle = `rgba(30, 18, 12, ${0.45 * b})`;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.ellipse(eye.x, top + lidH - eye.h * 0.18 * (1 - b), eye.w / 2, eye.h * 0.18 * (1 - b) + 0.5,
                0, 0.1, Math.PI - 0.1);
            ctx.stroke();
            ctx.restore();
        });
    }

    function render(t) {
        const W = FACE.width, H = FACE.height;
        ctx.clearRect(0, 0, W, H);
        ctx.save();

        // Gentle idle head movement, a little more lively while talking.
        const talk = face.open;
        const angle = 0.010 * Math.sin(t * 0.47) + 0.005 * Math.sin(t * 1.31) + 0.006 * talk * Math.sin(t * 3.1);
        const dx = 4 * Math.sin(t * 0.36);
        const dy = 3 * Math.sin(t * 0.53) + 3 * talk;
        const scale = 1.05 + 0.004 * Math.sin(t * 1.1); // slight zoom hides the edges when rotating
        ctx.translate(W / 2 + dx, H * 0.55 + dy);
        ctx.rotate(angle);
        ctx.scale(scale, scale);
        ctx.translate(-W / 2, -H * 0.55);

        ctx.drawImage(img, 0, 0, W, H);

        const drop = face.open * FACE.maxDrop;
        if (drop > 0.4) {
            drawMouthInterior(drop);
            drawJaw(drop);
            ctx.drawImage(jawCanvas, 0, 0);
        }
        drawEyelids();
        ctx.restore();
    }

    // ==================================================================
    // 2. ANIMATION DRIVERS (mouth + blinking)
    // ==================================================================
    const speechState = { speaking: false, nextSyllable: 0, closeUntil: 0 };
    let blinkAt = performance.now() + 2000;
    let blinkStart = -1;
    let doubleBlink = false;

    function updateMouth(now) {
        if (speechState.speaking) {
            if (now < speechState.closeUntil) {
                face.openTarget = 0.05;          // brief closure at word/consonant boundaries
            } else if (now >= speechState.nextSyllable) {
                const rate = parseFloat(rateInput.value) || 1;
                face.openTarget = Math.random() < 0.15 ? 0.12 : 0.35 + Math.random() * 0.65;
                face.wide = 0.85 + Math.random() * 0.22;
                speechState.nextSyllable = now + (95 + Math.random() * 110) / rate;
            }
        } else {
            face.openTarget = 0;
        }
    }

    function updateBlink(now) {
        if (blinkStart < 0 && now >= blinkAt) blinkStart = now;
        if (blinkStart >= 0) {
            const dur = 170;
            const p = (now - blinkStart) / dur;
            const v = p >= 1 ? 0 : Math.sin(Math.PI * Math.min(p, 1));
            face.blink[0] = face.blink[1] = v;
            if (p >= 1) {
                blinkStart = -1;
                if (!doubleBlink && Math.random() < 0.2) {
                    doubleBlink = true;
                    blinkAt = now + 120;
                } else {
                    doubleBlink = false;
                    blinkAt = now + 2200 + Math.random() * 4000;
                }
            }
        }
    }

    let last = performance.now();
    let manualMouth = null; // set by window.avatar.setMouth() for testing
    function loop(now) {
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        updateMouth(now);
        updateBlink(now);
        const target = manualMouth !== null ? manualMouth : face.openTarget;
        const speed = target > face.open ? 30 : 18; // open fast, close a bit slower
        face.open += (target - face.open) * (1 - Math.exp(-dt * speed));
        render(now / 1000);
        requestAnimationFrame(loop);
    }

    img.onload = () => requestAnimationFrame(loop);
    img.src = FACE.src;

    // ==================================================================
    // 3. VOICE (text-to-speech)
    // ==================================================================
    const synth = window.speechSynthesis;
    const queue = [];
    let currentUtterance = null; // keep a reference so Chrome doesn't garbage-collect it
    let safetyTimer = null;
    let voices = [];

    function loadVoices() {
        if (!synth) return;
        voices = synth.getVoices().filter((v) => /^en/i.test(v.lang));
        if (!voices.length) voices = synth.getVoices();
        const saved = store.get('avatar.voice', '');
        const preferred = /Microsoft (Guy|Davis|Andrew|Christopher|Eric|Roger|Steffan|Brian)|Google UK English Male|Daniel|Aaron|Alex|Fred|Male/i;
        voiceSelect.innerHTML = '';
        voices.forEach((v, i) => {
            const o = document.createElement('option');
            o.value = v.name;
            o.textContent = `${v.name} (${v.lang})`;
            voiceSelect.appendChild(o);
        });
        const pick = voices.find((v) => v.name === saved) || voices.find((v) => preferred.test(v.name)) || voices[0];
        if (pick) voiceSelect.value = pick.name;
    }
    if (synth) {
        loadVoices();
        synth.addEventListener?.('voiceschanged', loadVoices);
    }

    rateInput.value = store.get('avatar.rate', '1');
    pitchInput.value = store.get('avatar.pitch', '0.9');
    mutedInput.checked = store.get('avatar.muted', '0') === '1';
    voiceSelect.addEventListener('change', () => store.set('avatar.voice', voiceSelect.value));
    rateInput.addEventListener('change', () => store.set('avatar.rate', rateInput.value));
    pitchInput.addEventListener('change', () => store.set('avatar.pitch', pitchInput.value));
    mutedInput.addEventListener('change', () => store.set('avatar.muted', mutedInput.checked ? '1' : '0'));

    function cleanForSpeech(text) {
        return text
            .replace(/https?:\/\/\S+/g, '')
            .replace(/[*_#`>~]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function setSpeaking(on) {
        speechState.speaking = on;
        frame.classList.toggle('speaking', on);
        if (on) setStatus('Speaking...');
        else if (!busy && !listening) setStatus('Tap the mic or type a question');
    }

    function say(text) {
        const clean = cleanForSpeech(text);
        if (!clean) return;
        queue.push(clean);
        if (!currentUtterance) speakNext();
    }

    function speakNext() {
        clearTimeout(safetyTimer);
        const text = queue.shift();
        if (!text) {
            currentUtterance = null;
            setSpeaking(false);
            return;
        }
        // Rough length estimate, used for silent mode and as a safety net.
        const rate = parseFloat(rateInput.value) || 1;
        const estimateMs = (text.split(/\s+/).length / 2.7) * 1000 / rate + 400;

        if (!synth || mutedInput.checked) {
            // No voice: still move the mouth for about as long as the line would take.
            currentUtterance = { silent: true };
            setSpeaking(true);
            safetyTimer = setTimeout(speakNext, estimateMs);
            return;
        }

        const u = new SpeechSynthesisUtterance(text);
        const voice = voices.find((v) => v.name === voiceSelect.value);
        if (voice) u.voice = voice;
        u.rate = rate;
        u.pitch = parseFloat(pitchInput.value) || 1;
        u.onstart = () => setSpeaking(true);
        u.onboundary = (e) => {
            if (e.name && e.name !== 'word') return;
            // Close the lips briefly between words, longer on m/b/p sounds.
            const word = text.slice(e.charIndex, e.charIndex + 12);
            const lips = /^[mbp]/i.test(word);
            speechState.closeUntil = performance.now() + (lips ? 90 : 45);
            speechState.nextSyllable = speechState.closeUntil;
        };
        u.onend = u.onerror = () => {
            if (currentUtterance === u) speakNext();
        };
        currentUtterance = u;
        setSpeaking(true);
        synth.speak(u);
        // Some browsers occasionally never fire onend; don't get stuck.
        safetyTimer = setTimeout(() => {
            if (currentUtterance === u) { synth.cancel(); speakNext(); }
        }, estimateMs * 2 + 4000);
    }

    function stopSpeaking() {
        queue.length = 0;
        clearTimeout(safetyTimer);
        currentUtterance = null;
        if (synth) synth.cancel();
        setSpeaking(false);
    }

    // iOS Safari only allows speech after the first tap; prime it once.
    let primed = false;
    function primeSpeech() {
        if (primed || !synth) return;
        primed = true;
        const u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        synth.speak(u);
    }
    window.addEventListener('pointerdown', primeSpeech, { once: true });
    window.addEventListener('keydown', primeSpeech, { once: true });

    // ==================================================================
    // 4. CHAT
    // ==================================================================
    const history = [];
    let busy = false;

    function setStatus(text) { statusEl.textContent = text; }

    function addMessage(role, text) {
        const el = document.createElement('div');
        el.className = `msg ${role}`;
        el.textContent = text;
        logEl.appendChild(el);
        logEl.scrollTop = logEl.scrollHeight;
        return el;
    }

    // Pull complete sentences off the front of the buffer so the avatar can
    // start talking before the whole reply has arrived.
    function takeSentences(buffer, flush) {
        const out = [];
        const re = /[^.!?\n]*[.!?\n]+["')\]]*\s+/g;
        let m, end = 0;
        while ((m = re.exec(buffer)) !== null) {
            if (m.index !== end) break;
            end = re.lastIndex;
        }
        let pending = buffer.slice(0, end);
        let rest = buffer.slice(end);
        if (flush) { pending += rest; rest = ''; }
        // Group very short pieces so speech doesn't sound choppy.
        pending.split(/(?<=[.!?\n]["')\]]*)\s+/).forEach((s) => {
            if (!s.trim()) return;
            if (out.length && out[out.length - 1].length < 25) out[out.length - 1] += ' ' + s;
            else out.push(s);
        });
        return { sentences: out, rest };
    }

    async function send(text) {
        text = text.trim();
        if (!text || busy) return;
        stopSpeaking();
        stopListening();
        suggestions.hidden = true;
        busy = true;
        sendBtn.disabled = true;
        input.value = '';

        addMessage('user', text);
        history.push({ role: 'user', content: text });

        const bubble = addMessage('assistant', '');
        bubble.classList.add('typing');
        setStatus('Thinking...');

        let full = '';
        let buffer = '';
        try {
            const res = await fetch('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ messages: history }),
            });
            if (!res.ok || !res.body) {
                const msg = (await res.text().catch(() => '')) || 'Sorry, something went wrong. Try again?';
                full = msg;
                bubble.textContent = msg;
                say(msg);
            } else {
                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                for (;;) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    const chunk = decoder.decode(value, { stream: true });
                    full += chunk;
                    buffer += chunk;
                    bubble.textContent = full;
                    logEl.scrollTop = logEl.scrollHeight;
                    const { sentences, rest } = takeSentences(buffer, false);
                    buffer = rest;
                    sentences.forEach(say);
                }
                takeSentences(buffer, true).sentences.forEach(say);
            }
        } catch (err) {
            full = "Hmm, I can't reach the server right now. Check your connection and try again.";
            bubble.textContent = full;
            say(full);
        }

        bubble.classList.remove('typing');
        if (!full.trim()) bubble.remove();
        if (full.trim() && history[history.length - 1].role === 'user') {
            history.push({ role: 'assistant', content: full.trim() });
        }
        busy = false;
        sendBtn.disabled = false;
        if (!speechState.speaking) setStatus('Tap the mic or type a question');
    }

    form.addEventListener('submit', (e) => {
        e.preventDefault();
        send(input.value);
    });
    suggestions.addEventListener('click', (e) => {
        if (e.target.tagName === 'BUTTON') send(e.target.textContent);
    });

    // Greeting: shown right away, spoken when the visitor first taps the face.
    addMessage('assistant', GREETING);
    let greeted = false;
    canvas.addEventListener('click', () => {
        if (busy) return;
        if (speechState.speaking) { stopSpeaking(); return; }
        if (!greeted) { greeted = true; say(GREETING); }
    });
    canvas.style.cursor = 'pointer';
    setStatus('Tap my face to say hi');

    // ==================================================================
    // 5. MICROPHONE (speech-to-text, where the browser supports it)
    // ==================================================================
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    let recognizer = null;
    let listening = false;

    function stopListening() {
        if (recognizer && listening) recognizer.abort();
    }

    if (!Recognition) {
        micBtn.hidden = true;
    } else {
        micBtn.addEventListener('click', () => {
            if (listening) { recognizer.stop(); return; }
            stopSpeaking();
            recognizer = new Recognition();
            recognizer.lang = 'en-US';
            recognizer.interimResults = true;
            recognizer.maxAlternatives = 1;
            let finalText = '';
            recognizer.onstart = () => {
                listening = true;
                micBtn.classList.add('listening');
                setStatus('Listening...');
            };
            recognizer.onresult = (e) => {
                let interim = '';
                for (let i = e.resultIndex; i < e.results.length; i++) {
                    if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
                    else interim += e.results[i][0].transcript;
                }
                input.value = (finalText + interim).trim();
            };
            recognizer.onerror = (e) => {
                if (e.error === 'not-allowed') setStatus('Microphone access was blocked');
            };
            recognizer.onend = () => {
                listening = false;
                micBtn.classList.remove('listening');
                if (finalText.trim()) send(finalText);
                else if (!busy && !speechState.speaking) setStatus('Tap the mic or type a question');
            };
            recognizer.start();
        });
    }

    // ==================================================================
    // 6. SETTINGS
    // ==================================================================
    document.getElementById('settingsBtn').addEventListener('click', () => settings.showModal());
    document.getElementById('testVoice').addEventListener('click', () => {
        stopSpeaking();
        say("Hey! This is how I sound. Let's find you a great spot tonight.");
    });

    // Handy for tuning the face: avatar.setMouth(0.8) holds the mouth open, avatar.setMouth(null) releases it.
    window.avatar = {
        setMouth(v) { manualMouth = v; },
        blink() { blinkAt = performance.now(); },
        say,
    };
})();
