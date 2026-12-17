// VK-specific transport for the existing KLG Playgama WebGL player.
// Playgama owns VKWebAppInit. Never initialize VK Bridge a second time.
function bindSandBlockVK(bridge, host, notify) {
    const query = new URLSearchParams(location.search);
    const id = query.get('vk_app_id') || query.get('api_id');
    const language = query.get('vk_language') || (query.get('language') === '3' ? 'en' : 'ru');
    const supported = ['ru', 'en', 'pt', 'es', 'it', 'de', 'fr', 'zh', 'ko', 'ja', 'id'];
    const locale = language.toLowerCase().split(/[-_]/)[0];
    window.getPlatformLanguage = () => supported.includes(locale) ? locale : 'ru';

    if (!id && bridge.platform.id !== 'vk') {
        bridge.platform.on('pause_state_changed', value => notify('OnPauseStateChanged', String(value)));
        console.info('[SandBlockFill] Standalone preview, no VK launch parameters');
        return;
    }
    if (id !== '54975114' || bridge.platform.id !== 'vk' || !window.vkBridge)
        throw new Error('VK launch does not match this game');

    const sdk = window.vkBridge;
    console.info('[SandBlockFill] VK Bridge initialized', bridge.platform.id, window.getPlatformLanguage());

    // Keep host interruptions separate from the ad and audio restrictions owned by Unity.
    let hidden = false;
    let platformPaused = bridge.platform.isPaused;
    let paused;
    function syncPause() {
        const next = Boolean(hidden || document.hidden || platformPaused);
        if (next === paused) return;
        paused = next;
        notify('OnPauseStateChanged', String(next));
    }
    sdk.subscribe(({ detail }) => {
        if (detail.type === 'VKWebAppViewHide') hidden = true;
        else if (detail.type === 'VKWebAppViewRestore') hidden = false;
        else return;
        syncPause();
    });
    document.addEventListener('visibilitychange', syncPause);
    bridge.platform.on('pause_state_changed', value => {
        platformPaused = value;
        syncPause();
    });
    syncPause();

    const transfer = createVKSave(sdk);
    let confirmedWrite = false;
    host.storage = async (id, action, keys, values) => {
        let result;
        try {
            result = await transfer(action, keys, values);
            if (action === 'read') console.info('[SandBlockFill] VK progress loaded');
            else if (!confirmedWrite) {
                confirmedWrite = true;
                console.info('[SandBlockFill] VK progress saved');
            }
        } catch (error) {
            result = {success: false, error: 'VK storage ' + action + ' failed'};
        }
        window.unityInstance.SendMessage('KlgPlaygamaReceiver', 'OnStorageResult', JSON.stringify({id, ...result}));
    };

    // Native availability checks can reject. Never open an ad after a negative check
    // or grant coins for a rejected or cancelled request.
    async function ad(reward) {
        const event = reward ? 'OnRewardedStateChanged' : 'OnInterstitialStateChanged';
        const params = reward ? {ad_format: 'reward', use_waterfall: true} : {ad_format: 'interstitial'};
        try {
            const available = await klgBounded(sdk.send('VKWebAppCheckNativeAds', params), 'VK check', 3500);
            if (available.result !== true) return notify(event, 'failed');
            notify(event, 'opened');
            const result = await klgBounded(sdk.send('VKWebAppShowNativeAds', params), 'VK ad', 180000);
            if (result.result !== true) return notify(event, 'failed');
            if (reward) notify(event, 'rewarded');
            notify(event, 'closed');
        } catch {
            notify(event, 'failed');
        }
    }
    window.showInterstitial = () => ad(false);
    window.showRewarded = () => ad(true);
}

// One VK record for the whole numeric PlayerPrefs snapshot. Keep long ticks as strings.
function createVKSave(sdk) {
    const key = 'SandBlockFill_v1';
    let snapshot;
    // Retry an early transport rejection once within the existing five-second Unity deadline.
    // An unanswered request, a malformed record or an uncertain write must never be replayed.
    async function readRecord() {
        const get = () => sdk.send('VKWebAppStorageGet', {keys: [key]});
        const start = Date.now();
        try {
            return await get();
        } catch (error) {
            if (Date.now() - start > 3500) throw error;
            await new Promise(resolve => setTimeout(resolve, 350));
            if (Date.now() - start > 4000) throw error;
            return get();
        }
    }
    return async function transfer(action, keys, values) {
        if (!keys.length || keys.some(k => !/^[A-Za-z0-9_]+$/.test(k))) throw Error('Invalid keys');
        if (action === 'read') {
            snapshot = undefined;
            const response = await klgBounded(readRecord(), 'VK read', 4500);
            const row = response.keys.find(item => item.key === key);
            if (typeof row?.value !== 'string') throw Error('Incomplete VK read');
            const data = row.value === '' ? {} : JSON.parse(row.value);
            if (!data || Array.isArray(data) || typeof data !== 'object' ||
                Object.values(data).some(v => typeof v !== 'string' || !/^\d+$/.test(v)))
                throw Error('Invalid VK data');
            snapshot = data;
            return {success: true, found: keys.map(k => Object.hasOwn(data, k)), values: keys.map(k => data[k] ?? '')};
        }
        if (!snapshot) throw Error('No safe VK snapshot');
        const next = {...snapshot};
        if (action === 'delete') keys.forEach(k => delete next[k]);
        else if (action === 'write' && values.length === keys.length)
            keys.forEach((k, i) => { next[k] = values[i]; });
        else throw Error('Invalid VK mutation');
        const value = JSON.stringify(next);
        if (new TextEncoder().encode(value).length > 4096) throw Error('VK save too large');
        const response = await klgBounded(sdk.send('VKWebAppStorageSet', {key, value}), 'VK write', 15000);
        if (response.result !== true) throw Error('Unconfirmed VK write');
        snapshot = next;
        return {success: true};
    };
}
