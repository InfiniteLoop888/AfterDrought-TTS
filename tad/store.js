// IndexedDB 封装：音频缓存（audios）与配置（configs）。
// 全部方法都做了降级——环境不支持 IndexedDB 时返回空值而不是抛错，
// 这样扩展在没有存储能力的内嵌浏览器里也能跑，只是不缓存。

export const audioStore = {
    db: null,
    opening: null,
    open() {
        if (this.db) return Promise.resolve(this.db);
        if (this.opening) return this.opening;
        this.opening = new Promise((resolve) => {
            if (!globalThis.indexedDB) {
                resolve(null);
                return;
            }
            const request = indexedDB.open('AfterDroughtTTS', 1);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains('audios')) db.createObjectStore('audios', { keyPath: 'key' });
                if (!db.objectStoreNames.contains('configs')) db.createObjectStore('configs');
            };
            request.onsuccess = () => {
                this.db = request.result;
                resolve(this.db);
            };
            request.onerror = () => resolve(null);
        });
        return this.opening;
    },
    async get(key) {
        const db = await this.open();
        if (!db) return null;
        return new Promise((resolve) => {
            const tx = db.transaction('audios', 'readonly');
            const request = tx.objectStore('audios').get(key);
            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => resolve(null);
            tx.onabort = () => resolve(null);
        });
    },
    async put(record) {
        const db = await this.open();
        if (!db) return;
        await new Promise((resolve, reject) => {
            const tx = db.transaction('audios', 'readwrite');
            tx.objectStore('audios').put(record);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error('写入音频缓存失败'));
            // 配额写满时事务走的是 abort，error 事件不一定到。只挂 onerror 的话这个 Promise 永远不结束，
            // 上层处理 QuotaExceededError 的那段（清理旧语音 + 提示）就永远轮不到。
            tx.onabort = () => reject(tx.error || new DOMException('写入被中止', 'AbortError'));
        });
    },
    async delete(key) {
        const db = await this.open();
        if (!db) return;
        await new Promise((resolve) => {
            const tx = db.transaction('audios', 'readwrite');
            tx.objectStore('audios').delete(key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
        });
    },
    // 只要键：刷新后靠它判断「这句本机有缓存」，不用把所有 blob 读进内存。
    async keys() {
        const db = await this.open();
        if (!db) return [];
        return new Promise((resolve) => {
            const tx = db.transaction('audios', 'readonly');
            const request = tx.objectStore('audios').getAllKeys();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => resolve([]);
            tx.onabort = () => resolve([]);
        });
    },
    // 键 + 每条字节数，用游标一条条过：启动时拿它初始化「条数 / 总大小」的内存账，
    // 之后就不用每生成一句都把所有记录读一遍了。
    async index() {
        const db = await this.open();
        if (!db) return { entries: [], bytes: 0 };
        return new Promise((resolve) => {
            const entries = [];
            let bytes = 0;
            const done = () => resolve({ entries, bytes });
            const tx = db.transaction('audios', 'readonly');
            const request = tx.objectStore('audios').openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) {
                    done();
                    return;
                }
                const size = cursor.value?.blob?.size || 0;
                entries.push({ key: String(cursor.key), size });
                bytes += size;
                cursor.continue();
            };
            request.onerror = done;
            tx.onabort = done;
        });
    },
    // 淘汰时一次事务删完，别一条一条开。
    async removeMany(keys) {
        const db = await this.open();
        const list = (keys || []).filter(Boolean);
        if (!db || !list.length) return;
        await new Promise((resolve) => {
            const tx = db.transaction('audios', 'readwrite');
            const store = tx.objectStore('audios');
            list.forEach((key) => store.delete(key));
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
        });
    },
    // 播放过的句子要刷新 timestamp，淘汰才是「最近最少使用」而不是先进先出。
    // 调用方批量攒一会儿再写，这里一个事务里读完改完。
    async touchMany(keys, timestamp = Date.now()) {
        const db = await this.open();
        const list = (keys || []).filter(Boolean);
        if (!db || !list.length) return;
        await new Promise((resolve) => {
            const tx = db.transaction('audios', 'readwrite');
            const store = tx.objectStore('audios');
            list.forEach((key) => {
                const request = store.get(key);
                request.onsuccess = () => {
                    const record = request.result;
                    if (!record) return;
                    record.timestamp = timestamp;
                    store.put(record);
                };
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
        });
    },
    async all() {
        const db = await this.open();
        if (!db) return [];
        return new Promise((resolve) => {
            const tx = db.transaction('audios', 'readonly');
            const request = tx.objectStore('audios').getAll();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => resolve([]);
            tx.onabort = () => resolve([]);
        });
    },
    async clear() {
        const db = await this.open();
        if (!db) return;
        await new Promise((resolve) => {
            const tx = db.transaction('audios', 'readwrite');
            tx.objectStore('audios').clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
        });
    },
    async getConfig(key) {
        const db = await this.open();
        if (!db) return null;
        return new Promise((resolve) => {
            const tx = db.transaction('configs', 'readonly');
            const request = tx.objectStore('configs').get(key);
            request.onsuccess = () => resolve(request.result ?? null);
            request.onerror = () => resolve(null);
            tx.onabort = () => resolve(null);
        });
    },
    async setConfig(key, value) {
        const db = await this.open();
        if (!db) return;
        await new Promise((resolve) => {
            const tx = db.transaction('configs', 'readwrite');
            tx.objectStore('configs').put(value, key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
        });
    },
};
