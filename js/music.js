/**
 * 背景音乐：播放本地音频《Christmas List》的高潮片段并循环。
 *
 * 音频文件放在 music/christmas-list.mp3，默认循环 44s–75s（第一次副歌高潮）。
 * 用 Web Audio API 解码后通过 AudioBufferSourceNode 设置 loopStart / loopEnd，
 * 循环由音频线程完成，不会像 <audio> 那样每次 seek 产生空隙或抖动。
 *
 * 浏览器自动播放策略：多数浏览器禁止「未经用户交互直接发声」，
 * 所以这里先尝试自动播放，若被拦截则在用户第一次点击/按键时自动开始。
 */
import { CONFIG } from './config.js';
import { isDemoMode } from './demo.js';

const DEFAULT_SRC = './music/christmas-list.mp3';
const DEFAULT_START = 44;
const DEFAULT_END = 75;
const DEFAULT_VOLUME = 0.55;
const FADE_IN = 0.6;
const FADE_OUT = 0.25;

let ctx = null;
let master = null;
let buffer = null;
let source = null;
let loadPromise = null;
let startPromise = null;
let isPlaying = false;
let userMuted = false;
let unlockListeners = [];
let stateListener = null;
let errorListener = null;

export function onMusicStateChange(listener) {
    stateListener = listener;
}

export function onMusicError(listener) {
    errorListener = listener;
}

function getConfig() {
    const music = CONFIG.music || {};
    return {
        src: music.src || DEFAULT_SRC,
        start: Number.isFinite(Number(music.start)) ? Number(music.start) : DEFAULT_START,
        end: Number.isFinite(Number(music.end)) ? Number(music.end) : DEFAULT_END,
        volume: Number.isFinite(Number(music.volume)) ? Number(music.volume) : DEFAULT_VOLUME,
    };
}

function getContext() {
    if (!ctx) {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) return null;

        ctx = new AudioContextClass();

        master = ctx.createGain();
        master.gain.value = 0;
        master.connect(ctx.destination);
    }
    return ctx;
}

/** 根据配置计算循环区间（秒）。 */
function resolveClip(duration) {
    const { start, end } = getConfig();

    if (!Number.isFinite(duration) || duration <= 0) {
        return { start: 0, end: 0 };
    }

    // end <= start 表示「整段循环」，适合用户已经自己剪好的高潮片段。
    if (!(end > start)) {
        return { start: 0, end: duration };
    }

    const safeStart = Math.max(0, Math.min(start, Math.max(0, duration - 0.5)));
    const safeEnd = Math.min(end, duration);

    // 音频本身比配置的区间还短（例如放的是 30 秒高潮剪辑），自动改为整段循环。
    if (safeEnd - safeStart < 1) {
        return { start: 0, end: duration };
    }

    return { start: safeStart, end: safeEnd };
}

function loadBuffer() {
    if (buffer) return Promise.resolve(buffer);
    if (loadPromise) return loadPromise;

    const audioCtx = getContext();
    const { src } = getConfig();

    if (!audioCtx) {
        return Promise.reject(new Error('当前浏览器不支持 Web Audio'));
    }

    loadPromise = fetch(src, { cache: 'force-cache' })
        .then((response) => {
            if (!response.ok) {
                throw new Error(`未找到音乐文件：${src.replace(/^\.\//, '')}`);
            }
            return response.arrayBuffer();
        })
        .then(
            (arrayBuffer) =>
                new Promise((resolve, reject) => {
                    audioCtx.decodeAudioData(arrayBuffer, resolve, reject);
                })
        )
        .then((decoded) => {
            buffer = decoded;
            return decoded;
        })
        .catch((err) => {
            // 允许用户补上文件后点击按钮重试
            loadPromise = null;
            throw err;
        });

    return loadPromise;
}

function reportError(err) {
    console.warn('[music]', err);
    errorListener?.(err?.message || '背景音乐加载失败');
}

function startMusic() {
    if (isPlaying) return Promise.resolve(true);
    if (startPromise) return startPromise;

    startPromise = (async () => {
        const audioCtx = getContext();
        if (!audioCtx || audioCtx.state !== 'running') return false;

        let decoded;
        try {
            decoded = await loadBuffer();
        } catch (err) {
            reportError(err);
            return false;
        }

        // 等待解码期间用户可能已经点了关闭
        if (userMuted || isPlaying) return isPlaying;

        const { volume } = getConfig();
        const clip = resolveClip(decoded.duration);
        const now = audioCtx.currentTime;

        master.gain.cancelScheduledValues(now);
        master.gain.setValueAtTime(0.0001, now);
        master.gain.exponentialRampToValueAtTime(Math.max(0.001, volume), now + FADE_IN);

        source = audioCtx.createBufferSource();
        source.buffer = decoded;
        source.loop = true;
        source.loopStart = clip.start;
        source.loopEnd = clip.end;
        source.connect(master);
        source.start(now, clip.start);

        isPlaying = true;
        stateListener?.(true);
        return true;
    })().finally(() => {
        startPromise = null;
    });

    return startPromise;
}

function stopMusic() {
    if (!isPlaying && !source) return;

    if (ctx && master) {
        const now = ctx.currentTime;
        master.gain.cancelScheduledValues(now);
        master.gain.setTargetAtTime(0.0001, now, FADE_OUT / 3);
    }

    if (source) {
        const oldSource = source;
        source = null;
        try {
            oldSource.stop(ctx.currentTime + FADE_OUT);
        } catch {
            // 已经停止过就忽略
        }
        oldSource.onended = () => oldSource.disconnect();
    }

    isPlaying = false;
    stateListener?.(false);
}

function removeUnlockListeners() {
    unlockListeners.forEach(([event, handler]) => window.removeEventListener(event, handler));
    unlockListeners = [];
}

/**
 * 页面启动时调用：先尝试自动播放；如果被浏览器拦截，就等第一次交互自动开始。
 * @returns {boolean} 当前是否已经在播放
 */
export function initMusic() {
    // 演示模式通常用来录屏，保持静音以免打扰
    if (isDemoMode()) return false;

    const audioCtx = getContext();
    if (!audioCtx) return false;

    // 注意：必须先注册交互监听，再尝试 resume()。
    // 因为无手势时 ctx.resume() 的 Promise 可能一直 pending，等它再注册就永远等不到。
    const unlock = async (event) => {
        // 用户如果第一下就点了音乐开关，交给 toggleMusic 处理，别抢先出声
        if (event?.target?.closest?.('#music-btn')) return;

        if (userMuted) {
            removeUnlockListeners();
            return;
        }

        try {
            await audioCtx.resume();
        } catch {
            return;
        }

        if (audioCtx.state === 'running' && !userMuted) {
            await startMusic();
            removeUnlockListeners();
        }
    };

    ['pointerdown', 'keydown', 'touchstart'].forEach((event) => {
        window.addEventListener(event, unlock, { passive: true });
        unlockListeners.push([event, unlock]);
    });

    // 提前加载音频，缩短首次出声等待；失败会在真正播放时再提示。
    loadBuffer().catch(() => {});

    audioCtx.resume().then(async () => {
        if (audioCtx.state === 'running' && !userMuted) {
            const started = await startMusic();
            if (started) removeUnlockListeners();
        }
    }).catch(() => {
        // 被自动播放策略拒绝属正常情况，等用户首次交互即可
    });

    return isPlaying;
}

/** 手动开关音乐，返回切换后是否处于播放状态。 */
export async function toggleMusic() {
    const audioCtx = getContext();
    if (!audioCtx) return false;

    if (isPlaying) {
        userMuted = true;
        stopMusic();
        removeUnlockListeners();
        return false;
    }

    userMuted = false;
    try {
        await audioCtx.resume();
    } catch {
        return false;
    }

    if (audioCtx.state === 'running') {
        const started = await startMusic();
        removeUnlockListeners();
        return started;
    }
    return false;
}

export function isMusicPlaying() {
    return isPlaying;
}
