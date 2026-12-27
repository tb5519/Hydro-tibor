const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { it } = require('node:test');
const { buildSync } = require('esbuild');
const { chromium, webkit } = require('playwright');

const script = buildSync({
    entryPoints: [path.resolve(__dirname, '../packages/ui-default/components/lesson/noise.ts')],
    bundle: true, write: false, format: 'iife', globalName: 'LessonNoise',
}).outputFiles[0].text;
const executablePath = [process.env.HERO_CHROMIUM_PATH, chromium.executablePath(),
    path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium')]
    .find(file => file && fs.existsSync(file));

function prepareSignal() {
    // The oscillator and both meters run in a different context from the filter.
    // Disposing the filter must leave the original microphone usable.
    const source = new AudioContext();
    const input = source.createMediaStreamDestination();
    const original = input.stream.getAudioTracks()[0];
    function tone(frequency, amplitude) {
        const oscillator = source.createOscillator();
        const gain = source.createGain();
        oscillator.frequency.value = frequency;
        gain.gain.value = amplitude;
        oscillator.connect(gain).connect(input);
        oscillator.start();
        return gain.gain;
    }
    tone(150, .002);
    const speech = tone(500, 0);
    const silent = source.createGain();
    silent.gain.value = 0;
    silent.connect(source.destination);
    function meter(track) {
        const analyser = source.createAnalyser();
        const data = new Float32Array(analyser.fftSize);
        source.createMediaStreamSource(new MediaStream([track])).connect(analyser).connect(silent);
        return () => {
            analyser.getFloatTimeDomainData(data);
            return Math.sqrt(data.reduce((sum, sample) => sum + sample * sample, 0) / data.length);
        };
    }
    const raw = meter(original);
    document.querySelector('button').onclick = () => {
        const changes = [];
        void source.resume();
        const reserved = new AudioContext();
        void reserved.resume();
        const filter = LessonNoise.createLessonNoiseFilter(original, track => {
            changes.push(track?.readyState || 'fallback');
            if (!track) { window.fallback = true; return; }
            const filtered = meter(track);
            window.measure = async (amplitude, settleMs) => {
                speech.value = amplitude;
                const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
                // Let the attack/release envelope settle, then take the median
                // of several windows so one delayed render quantum cannot pass.
                await wait(settleMs);
                const levels = [];
                for (let i = 0; i < 9; i++) {
                    levels.push([raw(), filtered()]);
                    await wait(25);
                }
                return [0, 1].map(i => levels.map(row => row[i]).sort((a, b) => a - b)[4]);
            };
            window.release = async interrupt => {
                if (interrupt) await reserved.suspend();
                else filter.dispose();
                speech.value = .1;
                await new Promise(resolve => setTimeout(resolve, 300));
                const state = { changes, enhanced: track.readyState, original: original.readyState, level: raw() };
                window.measure = null;
                if (interrupt) {
                    original.stop();
                    await source.close();
                }
                return state;
            };
        }, reserved);
    };
}

for (const name of process.env.LESSON_MAC_BROWSERS === '1' ? ['chromium', 'webkit'] : ['chromium']) {
    it(`${name}: teacher noise suppression attenuates room tone, preserves speech and releases only its own track`, async t => {
        const browser = name === 'webkit' ? await webkit.launch() : await chromium.launch({ executablePath });
        t.after(() => browser.close());
        const page = await browser.newPage();
        await page.route('https://noise.test/**', route => route.fulfill({
            contentType: 'text/html', body: '<!doctype html><button>Join</button>',
        }));
        await page.goto('https://noise.test/');
        await page.addScriptTag({ content: script });
        await page.evaluate(prepareSignal);
        const enable = async () => {
            await page.click('button');
            await page.waitForFunction(() => !!window.measure || window.fallback, null, { timeout: 10000 });
            assert.ok(!await page.evaluate(() => window.fallback), 'filter should produce an enhanced track');
        };
        await enable();
        const quiet = await page.evaluate(() => measure(0, 1000));
        const voice = await page.evaluate(() => measure(.1, 300));
        const pause = await page.evaluate(() => measure(0, 1000));
        const db = ([raw, enhanced]) => (20 * Math.log10(enhanced / raw)).toFixed(1);
        t.diagnostic(`Level change in dB, quiet ${db(quiet)}, speech band ${db(voice)}, quiet again ${db(pause)}`);
        for (const [raw, enhanced] of [quiet, pause]) {
            assert.ok(raw > .0008, `synthetic room tone missing: ${raw}`);
            assert.ok(enhanced < raw * .7, `quiet level ${raw} became ${enhanced}`);
        }
        assert.ok(voice[0] > .04 && voice[1] > voice[0] * .75, `speech-band levels ${voice}`);
        for (const interrupt of [false, true]) {
            if (interrupt) await enable();
            const state = await page.evaluate(lost => release(lost), interrupt);
            assert.deepEqual(state.changes, interrupt ? ['live', 'fallback'] : ['live']);
            assert.equal(state.enhanced, 'ended');
            assert.equal(state.original, 'live');
            assert.ok(state.level > .04, 'unfiltered speech should still flow after bypass');
        }
    });
}
