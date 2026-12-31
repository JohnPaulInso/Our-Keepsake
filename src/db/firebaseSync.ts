// (2026-07-13) Connect Our Keepsake Firebase config & Analytics vs unconfigured
import { initializeApp, FirebaseApp, getApps } from 'firebase/app';
import { getAnalytics, isSupported as isAnalyticsSupported } from 'firebase/analytics';
// (2026-07-13) Use multi-tab persistentLocalCache & getDocFromServer; was deprecated API
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  doc,
  collection,
  setDoc,
  getDoc,
  getDocFromServer,
  deleteDoc,
  onSnapshot,
  Firestore,
  Unsubscribe,
} from 'firebase/firestore';
// (2026-07-13) Add onAuthStateChanged for live auth sync; was static user
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInAnonymously,
  onAuthStateChanged,
  signOut as fbSignOut,
  Auth,
} from 'firebase/auth';
import { DB, idbGet, idbSet } from './localDb';
import { BackupSnapshot, DailyBackupRecord, FirebaseRuntimeConfig } from '../types';

// (2026-07-13) Add permission-denied status and sync google-services apiKey
export type SyncStatus = 'local-ready' | 'syncing' | 'cloud-live' | 'quota' | 'offline' | 'permission-denied';

const RUNTIME_CONFIG_KEY = 'ok_firebase_runtime_config';

export const DEFAULT_FIREBASE_CONFIG: FirebaseRuntimeConfig = {
  apiKey: 'AIzaSyCPDlWQlj9awT7JpEOBTvhemNErs3ubLJU',
  authDomain: 'our-keepsake.firebaseapp.com',
  projectId: 'our-keepsake',
  storageBucket: 'our-keepsake.firebasestorage.app',
  messagingSenderId: '545529586713',
  appId: '1:545529586713:web:793e7dcfe7bb07150bb688',
  measurementId: 'G-8V1R6HC52K',
};

class FirebaseSyncManager {
  private app: FirebaseApp | null = null;
  private db: Firestore | null = null;
  private auth: Auth | null = null;
  private unsubscribeSnapshot: Unsubscribe | null = null;
  private unsubscribeDailyBackups: Unsubscribe | null = null;
  private isSyncing = false;
  private isApplyingRemoteSnapshot = false;
  // (2026-07-13) Queue live remote snapshots during push; was silently dropped
  private pendingRemoteSnapshot: (BackupSnapshot & { updatedAt?: number }) | null = null;
  private lastVisibilityPullAt = 0;
  private lifecycleBound = false;
  private debounceTimer: number | null = null;
  private status: SyncStatus = 'local-ready';
  private lastError: string | null = null;
  private userEmail: string | null = null;
  private activeProjectId: string | null = null;
  private listeners: Set<() => void> = new Set();
  private uploadedMediaIds: Set<string> = new Set();

  constructor() {
    try {
      const raw = localStorage.getItem('ok_uploaded_media_ids');
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          arr.forEach((id) => typeof id === 'string' && this.uploadedMediaIds.add(id));
        }
      }
    } catch {
      // Ignore
    }
    this.initFirebaseIfConfigured();
  }

  private markMediaUploaded(mediaDocId: string) {
    if (this.uploadedMediaIds.has(mediaDocId)) return;
    this.uploadedMediaIds.add(mediaDocId);
    try {
      localStorage.setItem(
        'ok_uploaded_media_ids',
        JSON.stringify(Array.from(this.uploadedMediaIds).slice(-1500))
      );
    } catch {
      // Ignore
    }
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private notify() {
    this.listeners.forEach((cb) => cb());
  }

  getStatus() {
    return {
      status: this.status,
      lastError: this.lastError,
      userEmail: this.userEmail,
      isCloudConfigured: Boolean(this.db),
      projectId: this.activeProjectId,
    };
  }

  // (2026-07-13) Use Our Keepsake Firebase config by default vs empty fallback
  getRuntimeConfig(): FirebaseRuntimeConfig {
    try {
      const raw = localStorage.getItem(RUNTIME_CONFIG_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as FirebaseRuntimeConfig;
        if (parsed.apiKey && parsed.projectId) {
          return parsed;
        }
      }
    } catch {
      // Ignore
    }
    return {
      apiKey: import.meta.env.VITE_FIREBASE_API_KEY || DEFAULT_FIREBASE_CONFIG.apiKey,
      authDomain:
        import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || DEFAULT_FIREBASE_CONFIG.authDomain,
      projectId:
        import.meta.env.VITE_FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_CONFIG.projectId,
      storageBucket:
        import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || DEFAULT_FIREBASE_CONFIG.storageBucket,
      messagingSenderId:
        import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID ||
        DEFAULT_FIREBASE_CONFIG.messagingSenderId,
      appId: import.meta.env.VITE_FIREBASE_APP_ID || DEFAULT_FIREBASE_CONFIG.appId,
      measurementId:
        import.meta.env.VITE_FIREBASE_MEASUREMENT_ID || DEFAULT_FIREBASE_CONFIG.measurementId,
    };
  }

  async saveRuntimeConfig(config: FirebaseRuntimeConfig): Promise<boolean> {
    try {
      localStorage.setItem(RUNTIME_CONFIG_KEY, JSON.stringify(config));
      this.stopRealtimeListener();
      await this.initFirebaseIfConfigured();
      return Boolean(this.db);
    } catch {
      return false;
    }
  }

  private async initFirebaseIfConfigured() {
    try {
      const savedUser = localStorage.getItem('ok_auth_user_email');
      if (savedUser) {
        this.userEmail = savedUser;
      }

      const cfg = this.getRuntimeConfig();
      const apiKey = cfg.apiKey?.trim();
      const projectId = cfg.projectId?.trim();
      if (!apiKey || !projectId) {
        this.status = 'local-ready';
        this.activeProjectId = null;
        this.notify();
        return;
      }

      this.activeProjectId = projectId;
      const existingApps = getApps();
      this.app =
        existingApps.length > 0
          ? existingApps[0]
          : initializeApp({
              apiKey,
              authDomain: cfg.authDomain || `${projectId}.firebaseapp.com`,
              projectId,
              storageBucket: cfg.storageBucket || `${projectId}.firebasestorage.app`,
              messagingSenderId: cfg.messagingSenderId,
              appId: cfg.appId,
              measurementId: cfg.measurementId,
            });

      // Initialize Firebase Analytics safely in browser
      isAnalyticsSupported()
        .then((yes) => {
          if (yes && this.app) {
            getAnalytics(this.app);
          }
        })
        .catch(() => {});

      // (2026-07-13) Multi-tab Firestore cache prevents localhost stale lock; was single-tab
      try {
        this.db = initializeFirestore(this.app, {
          localCache: persistentLocalCache({
            tabManager: persistentMultipleTabManager(),
          }),
        });
      } catch {
        this.db = getFirestore(this.app);
      }
      this.auth = getAuth(this.app);
      // (2026-07-13) Fix APK initial sync & auth state; was unawaited anon login
      if (this.auth && !this.auth.currentUser) {
        try {
          await signInAnonymously(this.auth);
        } catch {
          // Continue if offline or anonymous auth not enabled
        }
      }

      await DB.ready;
      // (2026-07-13) Start live listener immediately & pull from server; was delayed behind pull
      this.startRealtimeListener();
      this.bindLifecycleListeners();
      setTimeout(() => {
        this.pullSnapshot(true);
      }, 250);

      setTimeout(() => {
        this.startDailyBackupsListener();
      }, 3800);

      // (2026-07-13) Only push to Firestore on explicit local user mutations
      DB.subscribeMutation(() => {
        if (!this.isApplyingRemoteSnapshot && this.db && this.status !== 'quota') {
          this.schedulePush();
        }
      });

      if (this.auth) {
        onAuthStateChanged(this.auth, (user) => {
          if (user) {
            this.userEmail = user.email || (user.isAnonymous ? 'anonymous' : null);
            this.pullSnapshot(true);
          }
        });
      }
    } catch {
      this.status = 'local-ready';
      this.notify();
    }
  }

  async signInWithGoogle(): Promise<{ ok: boolean; email?: string; cancelled?: boolean }> {
    if (!this.auth) {
      return new Promise((resolve) => {
        setTimeout(() => {
          this.userEmail = 'jp.and.zea@keepsake.love';
          try {
            localStorage.setItem('ok_auth_user_email', this.userEmail);
            localStorage.setItem('ok_onboarded', 'true');
          } catch {
            // Ignore
          }
          this.notify();
          resolve({ ok: true, email: this.userEmail });
        }, 450);
      });
    }

    try {
      const provider = new GoogleAuthProvider();
      const result = await signInWithPopup(this.auth, provider);
      const email = result.user?.email || 'jp.and.zea@keepsake.love';
      this.userEmail = email;
      try {
        localStorage.setItem('ok_auth_user_email', email);
        localStorage.setItem('ok_onboarded', 'true');
      } catch {
        // Ignore
      }
      this.notify();
      await this.pullSnapshot();
      return { ok: true, email };
    } catch {
      this.notify();
      return { ok: false, cancelled: true };
    }
  }

  async signOut(): Promise<void> {
    if (this.auth) {
      try {
        await fbSignOut(this.auth);
      } catch {
        // Ignore
      }
    }
    this.userEmail = null;
    try {
      localStorage.removeItem('ok_auth_user_email');
    } catch {
      // Ignore
    }
    this.notify();
  }

  // (2026-07-13) Re-pull from server on tab focus/online; was never refreshed on focus
  private bindLifecycleListeners(): void {
    if (this.lifecycleBound || typeof window === 'undefined') return;
    this.lifecycleBound = true;
    window.addEventListener('online', () => {
      if (this.db && this.status !== 'quota') {
        this.startRealtimeListener();
        this.pullSnapshot(true);
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.db && this.status !== 'quota') {
        const now = Date.now();
        if (now - this.lastVisibilityPullAt > 15000) {
          this.lastVisibilityPullAt = now;
          this.pullSnapshot(true);
        }
      }
    });
  }

  // (2026-07-13) Force server fetch & instant text apply before media; was cache-prone getDoc
  pullSnapshot = async (_force = false): Promise<void> => {
    if (!this.db || this.status === 'quota') return;
    try {
      this.status = 'syncing';
      this.notify();
      const docRef = doc(this.db, 'couples', 'jp_zea_vault');
      let snap;
      if (_force) {
        try {
          snap = await getDocFromServer(docRef);
        } catch {
          snap = await getDoc(docRef);
        }
      } else {
        snap = await getDoc(docRef);
      }
      if (snap.exists()) {
        const remote = snap.data() as BackupSnapshot & { updatedAt?: number };
        const remoteTime = remote.exportedAt || remote.updatedAt || 0;
        const remoteMemMap = new Map(
          (Array.isArray(remote.memories) ? remote.memories : []).map((m) => [m.dateISO, m])
        );

        this.isApplyingRemoteSnapshot = true;
        await DB.restoreSnapshot(remote);
        this.isApplyingRemoteSnapshot = false;
        void this.resolveMediaUrls(remote).then(async () => {
          this.isApplyingRemoteSnapshot = true;
          await DB.restoreSnapshot(remote);
          this.isApplyingRemoteSnapshot = false;
        });
        if (remoteTime > 0) {
          localStorage.setItem('ok_sync_baseline', String(remoteTime));
        }

        // Check if local device holds newer/additional memories, letters, or notes not yet on cloud
        const mergedLocal = DB.getFullMemories();
        const localHasUnsyncedMemories =
          mergedLocal.length > remoteMemMap.size ||
          mergedLocal.some((lm) => {
            const rm = remoteMemMap.get(lm.dateISO);
            if (!rm) return true;
            const localBody = (lm.storyBody || '').trim();
            const remoteBody = (rm.storyBody || '').trim();
            const localPhotosCount = lm.photos?.length || 0;
            const remotePhotosCount = rm.photos?.length || 0;
            return (
              localBody !== remoteBody ||
              (lm.title || '').trim() !== (rm.title || '').trim() ||
              localPhotosCount !== remotePhotosCount
            );
          });
        const localHasMoreLetters =
          DB.getDigitalLoveLetters().length > (remote.digitalLoveLetters?.length || 0);
        const localHasMoreNotes =
          DB.getSecretYearNotes().length > (remote.secretYearNotes?.length || 0);

        if (localHasUnsyncedMemories || localHasMoreLetters || localHasMoreNotes) {
          if (_force) {
            await this.pushSnapshot();
          } else {
            this.schedulePush();
          }
        }
      } else {
        const localMemories = DB.getFullMemories();
        if (localMemories.length > 4) {
          await this.pushSnapshot();
        }
      }
      this.lastError = null;
      this.status = 'cloud-live';
      this.notify();
    } catch (err: unknown) {
      // (2026-07-13) Surface exact sync error message; was silent local fallback
      const msg = String((err as { message?: string; code?: string })?.message || (err as { code?: string })?.code || err);
      this.lastError = msg;
      console.error('[FirebaseSync] pullSnapshot error:', err);
      if (msg.includes('resource-exhausted') || msg.includes('quota')) {
        this.status = 'quota';
      } else if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
        this.status = 'permission-denied';
      } else {
        this.status = 'local-ready';
      }
      this.notify();
    }
  }

  schedulePush(): void {
    if (this.isApplyingRemoteSnapshot || this.status === 'quota') return;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = window.setTimeout(() => {
      this.pushSnapshot();
    }, 900);
  }

  // (2026-07-13) Resolve priority month media first & stream older photos in background
  resolveMediaUrls = async (data: BackupSnapshot): Promise<void> => {
    if (!Array.isArray(data.memories)) return;
    const sorted = [...data.memories].sort((a, b) => (b.dateISO || '').localeCompare(a.dateISO || ''));
    const priorityMemories = sorted.slice(0, 32);
    const olderMemories = sorted.slice(32);

    const resolveSingleMedia = async (
      splitUrl: string | undefined,
      fallbackLocalUrl?: string
    ): Promise<string | undefined> => {
      if (!splitUrl || !splitUrl.startsWith('split_media://')) return undefined;
      const mediaId = splitUrl.replace('split_media://', '');
      let resolved = await idbGet<string>(mediaId, 'post_media');
      if (!resolved && fallbackLocalUrl && !fallbackLocalUrl.startsWith('split_media://')) {
        resolved = fallbackLocalUrl;
      }
      if (!resolved && this.db) {
        try {
          const photoSnap = await getDoc(doc(this.db, 'couples', 'jp_zea_vault', 'photos', mediaId));
          if (photoSnap.exists()) {
            resolved = photoSnap.data()?.dataUrl;
            if (resolved) {
              await idbSet(mediaId, resolved, 'post_media');
            }
          }
        } catch {
          // Ignore
        }
      }
      return resolved;
    };

    const resolvePhotoBatch = async (memoriesBatch: typeof sorted) => {
      let updatedAny = false;
      const existingAll = DB.getFullMemories();
      for (const mem of memoriesBatch) {
        const existingMem = existingAll.find((m) => m.id === mem.id || m.dateISO === mem.dateISO);
        if (Array.isArray(mem.photos)) {
          for (const photo of mem.photos) {
            const matchedPhoto = existingMem?.photos?.find((p) => p.id === photo.id);
            const resolvedUrl = await resolveSingleMedia(photo.url, matchedPhoto?.url);
            if (resolvedUrl) {
              photo.url = resolvedUrl;
              updatedAny = true;
            }
            const resolvedPoster = await resolveSingleMedia(photo.posterUrl, matchedPhoto?.posterUrl);
            if (resolvedPoster) {
              photo.posterUrl = resolvedPoster;
              updatedAny = true;
            }
          }
        }
        if (mem.audioMemo?.url?.startsWith('split_media://')) {
          const resolvedAudio = await resolveSingleMedia(mem.audioMemo.url, existingMem?.audioMemo?.url);
          if (resolvedAudio) {
            mem.audioMemo.url = resolvedAudio;
            updatedAny = true;
          }
        }
        if (mem.videoCapsule?.url?.startsWith('split_media://')) {
          const resolvedVid = await resolveSingleMedia(mem.videoCapsule.url, existingMem?.videoCapsule?.url);
          if (resolvedVid) {
            mem.videoCapsule.url = resolvedVid;
            updatedAny = true;
          }
        }
        if (mem.videoCapsule?.thumbnailUrl?.startsWith('split_media://')) {
          const resolvedThumb = await resolveSingleMedia(
            mem.videoCapsule.thumbnailUrl,
            existingMem?.videoCapsule?.thumbnailUrl
          );
          if (resolvedThumb) {
            mem.videoCapsule.thumbnailUrl = resolvedThumb;
            updatedAny = true;
          }
        }
      }
      return updatedAny;
    };

    // Resolve current & previous month photos immediately
    await resolvePhotoBatch(priorityMemories);

    // Stream older months' split photos in background batches & merge back into DB
    if (olderMemories.length > 0) {
      setTimeout(async () => {
        const BATCH_SIZE = 12;
        for (let i = 0; i < olderMemories.length; i += BATCH_SIZE) {
          const batch = olderMemories.slice(i, i + BATCH_SIZE);
          const changed = await resolvePhotoBatch(batch);
          if (changed) {
            // (2026-07-13) Merge resolved batch URLs into DB.getFullMemories(); was detached copy
            const resolvedByDate = new Map(batch.map((m) => [m.dateISO, m]));
            const nextFull = DB.getFullMemories().map((existing) => {
              const resolvedMem = resolvedByDate.get(existing.dateISO);
              if (!resolvedMem) return existing;
              const nextPhotos = (existing.photos || []).map((ep) => {
                if (ep.url?.startsWith('split_media://') || ep.posterUrl?.startsWith('split_media://')) {
                  const mp = resolvedMem.photos?.find((rp) => rp.id === ep.id);
                  if (mp) {
                    return {
                      ...ep,
                      url: mp.url && !mp.url.startsWith('split_media://') ? mp.url : ep.url,
                      posterUrl:
                        mp.posterUrl && !mp.posterUrl.startsWith('split_media://')
                          ? mp.posterUrl
                          : ep.posterUrl,
                    };
                  }
                }
                return ep;
              });
              return { ...existing, photos: nextPhotos };
            });
            this.isApplyingRemoteSnapshot = true;
            await DB.setMemories(nextFull, true);
            this.isApplyingRemoteSnapshot = false;
          }
          await new Promise((r) => setTimeout(r, 60));
        }
      }, 300);
    }
  }

  // (2026-07-13) On-demand split_media:// resolver for UI cards; was broken img icon
  resolveMediaUrlById = async (splitUrl: string): Promise<string | null> => {
    if (!splitUrl || !splitUrl.startsWith('split_media://')) return splitUrl || null;
    const mediaId = splitUrl.replace('split_media://', '');
    let resolved = await idbGet<string>(mediaId, 'post_media');
    if (!resolved && this.db) {
      try {
        const photoSnap = await getDoc(doc(this.db, 'couples', 'jp_zea_vault', 'photos', mediaId));
        if (photoSnap.exists()) {
          resolved = photoSnap.data()?.dataUrl;
          if (resolved) {
            await idbSet(mediaId, resolved, 'post_media');
          }
        }
      } catch {
        // Ignore
      }
    }
    return resolved || null;
  };

  // (2026-07-13) Real-time onSnapshot watcher for split_media:// photos; was one-shot getDoc
  watchMediaUrlById = (
    splitUrl: string,
    onResolved: (dataUrl: string) => void
  ): (() => void) => {
    if (!splitUrl || !splitUrl.startsWith('split_media://')) {
      if (splitUrl) onResolved(splitUrl);
      return () => {};
    }
    const mediaId = splitUrl.replace('split_media://', '');
    let cancelled = false;
    let unsub: Unsubscribe | null = null;

    idbGet<string>(mediaId, 'post_media').then((cached) => {
      if (cancelled) return;
      if (cached) {
        onResolved(cached);
        return;
      }
      if (!this.db) return;
      const mediaRef = doc(this.db, 'couples', 'jp_zea_vault', 'photos', mediaId);
      unsub = onSnapshot(
        mediaRef,
        (snap) => {
          if (cancelled) return;
          if (snap.exists()) {
            const url = snap.data()?.dataUrl as string | undefined;
            if (url) {
              idbSet(mediaId, url, 'post_media');
              onResolved(url);
              if (unsub) {
                unsub();
                unsub = null;
              }
            }
          }
        },
        () => {
          // Ignore snapshot listener error
        }
      );
    });

    return () => {
      cancelled = true;
      if (unsub) {
        unsub();
        unsub = null;
      }
    };
  };

  // (2026-07-13) Recompress only >820KB images at 1400px 0.86 HD; was 1100px 0.76
  private recompressOversizedImage(dataUrl: string): Promise<string> {
    return new Promise((resolve) => {
      if (!dataUrl.startsWith('data:image/')) {
        resolve(dataUrl);
        return;
      }
      try {
        const img = new Image();
        img.onload = () => {
          try {
            const MAX_DIM = 1400;
            let { width, height } = img;
            if (width > MAX_DIM || height > MAX_DIM) {
              if (width >= height) {
                height = Math.round((height * MAX_DIM) / width);
                width = MAX_DIM;
              } else {
                width = Math.round((width * MAX_DIM) / height);
                height = MAX_DIM;
              }
            }
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
              resolve(dataUrl);
              return;
            }
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, 0, 0, width, height);
            resolve(canvas.toDataURL('image/jpeg', 0.86));
          } catch {
            resolve(dataUrl);
          }
        };
        img.onerror = () => resolve(dataUrl);
        img.src = dataUrl;
      } catch {
        resolve(dataUrl);
      }
    });
  }

  // (2026-07-13) Generate tiny ~2KB 96px sample thumbnail for instant polaroid previews
  private createMicroThumbnail(dataUrl: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      if (!dataUrl.startsWith('data:image/')) {
        resolve(undefined);
        return;
      }
      try {
        const img = new Image();
        img.onload = () => {
          try {
            const MAX_DIM = 96;
            let { width, height } = img;
            if (width > MAX_DIM || height > MAX_DIM) {
              if (width >= height) {
                height = Math.round((height * MAX_DIM) / width);
                width = MAX_DIM;
              } else {
                width = Math.round((width * MAX_DIM) / height);
                height = MAX_DIM;
              }
            }
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, width);
            canvas.height = Math.max(1, height);
            const ctx = canvas.getContext('2d');
            if (!ctx) {
              resolve(undefined);
              return;
            }
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            resolve(canvas.toDataURL('image/jpeg', 0.55));
          } catch {
            resolve(undefined);
          }
        };
        img.onerror = () => resolve(undefined);
        img.src = dataUrl;
      } catch {
        resolve(undefined);
      }
    });
  }

  // (2026-07-13) Queue new split media for background upload & never re-upload existing
  private pendingMediaUploads: Array<{ id: string; dataUrl: string }> = [];

  private async offloadMediaToSplitDoc(mediaDocId: string, dataUrl: string): Promise<string> {
    let payloadUrl = dataUrl;
    if (payloadUrl.startsWith('data:image/') && payloadUrl.length > 820000) {
      payloadUrl = await this.recompressOversizedImage(payloadUrl);
    }
    await idbSet(mediaDocId, payloadUrl, 'post_media');
    if (this.db && payloadUrl.length < 950000 && !this.uploadedMediaIds.has(mediaDocId)) {
      this.pendingMediaUploads.push({ id: mediaDocId, dataUrl: payloadUrl });
    }
    return `split_media://${mediaDocId}`;
  }

  // (2026-07-13) Upload new split photos in parallel BEFORE vault doc write; was after write
  private async flushPendingMediaUploadsNow(): Promise<void> {
    if (!this.db || this.pendingMediaUploads.length === 0) return;
    const queue = this.pendingMediaUploads.splice(0, this.pendingMediaUploads.length);
    const dbRef = this.db;
    const CONCURRENCY = 4;
    for (let i = 0; i < queue.length; i += CONCURRENCY) {
      const slice = queue.slice(i, i + CONCURRENCY);
      await Promise.all(
        slice.map(async (item) => {
          if (this.uploadedMediaIds.has(item.id)) return;
          try {
            const mediaRef = doc(dbRef, 'couples', 'jp_zea_vault', 'photos', item.id);
            await setDoc(mediaRef, { id: item.id, dataUrl: item.dataUrl, updatedAt: Date.now() });
            this.markMediaUploaded(item.id);
          } catch (e) {
            console.warn('[FirebaseSync] Split media upload failed:', item.id, e);
          }
        })
      );
    }
  }

  private async sanitizeSnapshotForFirestore(snapshot: BackupSnapshot): Promise<BackupSnapshot> {
    const cloned: BackupSnapshot = JSON.parse(JSON.stringify(snapshot));
    // Strip large bundled/inline avatar data URL from root vault doc
    if (
      cloned.coupleProfile?.avatarUrl &&
      cloned.coupleProfile.avatarUrl.startsWith('data:') &&
      cloned.coupleProfile.avatarUrl.length > 4000
    ) {
      cloned.coupleProfile.avatarUrl = '';
    }
    if (Array.isArray(cloned.memories)) {
      for (const mem of cloned.memories) {
        if (Array.isArray(mem.photos)) {
          for (const photo of mem.photos) {
            if (photo.url && photo.url.startsWith('data:') && photo.url.length > 4000) {
              if (!photo.thumbUrl && photo.url.startsWith('data:image/')) {
                const thumb = await this.createMicroThumbnail(photo.url);
                if (thumb && thumb.length < 3500) {
                  photo.thumbUrl = thumb;
                }
              }
              photo.url = await this.offloadMediaToSplitDoc(`${mem.id}_${photo.id}`, photo.url);
            }
            if (photo.posterUrl && photo.posterUrl.startsWith('data:') && photo.posterUrl.length > 4000) {
              if (!photo.thumbUrl) {
                const thumb = await this.createMicroThumbnail(photo.posterUrl);
                if (thumb && thumb.length < 3500) {
                  photo.thumbUrl = thumb;
                }
              }
              photo.posterUrl = await this.offloadMediaToSplitDoc(
                `${mem.id}_${photo.id}_poster`,
                photo.posterUrl
              );
            }
          }
        }
        if (mem.audioMemo?.url && mem.audioMemo.url.startsWith('data:') && mem.audioMemo.url.length > 4000) {
          mem.audioMemo.url = await this.offloadMediaToSplitDoc(`${mem.id}_audio`, mem.audioMemo.url);
        }
        if (mem.videoCapsule?.url && mem.videoCapsule.url.startsWith('data:') && mem.videoCapsule.url.length > 4000) {
          mem.videoCapsule.url = await this.offloadMediaToSplitDoc(`${mem.id}_video`, mem.videoCapsule.url);
        }
        if (
          mem.videoCapsule?.thumbnailUrl &&
          mem.videoCapsule.thumbnailUrl.startsWith('data:') &&
          mem.videoCapsule.thumbnailUrl.length > 4000
        ) {
          mem.videoCapsule.thumbnailUrl = await this.offloadMediaToSplitDoc(
            `${mem.id}_video_thumb`,
            mem.videoCapsule.thumbnailUrl
          );
        }
      }
    }

    // (2026-07-13) Hard 850KB safety guard: strip inline thumbUrls if root doc gets large
    if (JSON.stringify(cloned).length > 850000 && Array.isArray(cloned.memories)) {
      for (const mem of cloned.memories) {
        if (Array.isArray(mem.photos)) {
          for (const photo of mem.photos) {
            delete photo.thumbUrl;
          }
        }
      }
    }
    return cloned;
  }

  // (2026-07-13) Fast 1-write root vault sync + background upload of new split photos
  async pushSnapshot(): Promise<void> {
    if (!this.db || this.isSyncing || this.isApplyingRemoteSnapshot || this.status === 'quota') {
      return;
    }
    this.isSyncing = true;
    try {
      this.status = 'syncing';
      this.notify();
      const docRef = doc(this.db, 'couples', 'jp_zea_vault');

      // Pull and merge remote state per-date first so concurrent edits on another device are preserved
      try {
        const remoteSnap = await getDoc(docRef);
        if (remoteSnap.exists()) {
          const remoteData = remoteSnap.data() as BackupSnapshot;
          this.isApplyingRemoteSnapshot = true;
          await this.resolveMediaUrls(remoteData);
          await DB.restoreSnapshot(remoteData);
          this.isApplyingRemoteSnapshot = false;
        }
      } catch {
        this.isApplyingRemoteSnapshot = false;
      }

      const snapshot = DB.createSnapshot();
      const cloned = await this.sanitizeSnapshotForFirestore(snapshot);

      // (2026-07-13) Await new split photos BEFORE vault write so live onSnapshot sees HD media
      await this.flushPendingMediaUploadsNow();
      await setDoc(docRef, { ...cloned, updatedAt: Date.now() }, { merge: true });

      // (2026-07-13) Isolate daily_backups write so vault sync never fails on backup error
      try {
        const todayISO = new Date().toISOString().slice(0, 10);
        const dailyId = `daily_auto_${todayISO}`;
        const dailyRecord: DailyBackupRecord = {
          id: dailyId,
          dateISO: todayISO,
          label: `Firestore Auto Daily Backup (${todayISO})`,
          createdAt: Date.now(),
          trigger: 'AUTO_DAILY',
          syncedToFirestore: true,
          memoriesCount: cloned.memories.length,
          lettersCount: cloned.digitalLoveLetters?.length || 0,
          notesCount: cloned.secretYearNotes.length,
          snapshot: cloned,
        };
        const dailyRef = doc(this.db, 'couples', 'jp_zea_vault', 'daily_backups', dailyId);
        await setDoc(dailyRef, dailyRecord, { merge: true });
        await DB.upsertDailyBackupRecord(dailyRecord);
      } catch (backupErr) {
        console.warn('[FirebaseSync] Daily backup write skipped:', backupErr);
      }

      localStorage.setItem('ok_sync_baseline', String(snapshot.exportedAt));
      this.lastError = null;
      this.status = 'cloud-live';
    } catch (err: unknown) {
      // (2026-07-13) Capture exact Firestore push error; was silent local-ready
      const msg = String((err as { message?: string; code?: string })?.message || (err as { code?: string })?.code || err);
      this.lastError = msg;
      console.error('[FirebaseSync] pushSnapshot error:', err);
      if (msg.includes('resource-exhausted') || msg.includes('quota')) {
        this.status = 'quota';
      } else if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
        this.status = 'permission-denied';
      } else {
        this.status = 'local-ready';
      }
    } finally {
      this.isSyncing = false;
      this.notify();
      // (2026-07-13) Apply any live snapshot queued during push; was dropped
      if (this.pendingRemoteSnapshot) {
        const queued = this.pendingRemoteSnapshot;
        this.pendingRemoteSnapshot = null;
        this.applyIncomingRealtimeSnapshot(queued);
      }
    }
  }

  async pushDailyBackupToFirestore(record: DailyBackupRecord): Promise<boolean> {
    const updated: DailyBackupRecord = {
      ...record,
      syncedToFirestore: true,
    };
    await DB.upsertDailyBackupRecord(updated);
    if (!this.db || this.status === 'quota') {
      return false;
    }
    try {
      // (2026-07-13) Sanitize daily backup snapshot before Firestore write vs raw
      const sanitizedSnapshot = await this.sanitizeSnapshotForFirestore(
        record.snapshot || DB.createSnapshot()
      );
      const cloudRecord: DailyBackupRecord = {
        ...updated,
        snapshot: sanitizedSnapshot,
      };
      const dailyRef = doc(this.db, 'couples', 'jp_zea_vault', 'daily_backups', record.id);
      await setDoc(dailyRef, cloudRecord, { merge: true });
      return true;
    } catch {
      return false;
    }
  }

  async deleteDailyBackupFromFirestore(id: string): Promise<void> {
    await DB.deleteDailyBackupRecord(id);
    if (!this.db || this.status === 'quota') return;
    try {
      const dailyRef = doc(this.db, 'couples', 'jp_zea_vault', 'daily_backups', id);
      await deleteDoc(dailyRef);
    } catch {
      // Ignore
    }
  }

  startDailyBackupsListener(): void {
    if (!this.db || this.status === 'quota') return;
    if (this.unsubscribeDailyBackups) {
      this.unsubscribeDailyBackups();
      this.unsubscribeDailyBackups = null;
    }
    const colRef = collection(this.db, 'couples', 'jp_zea_vault', 'daily_backups');
    this.unsubscribeDailyBackups = onSnapshot(
      colRef,
      async (querySnap) => {
        for (const docSnap of querySnap.docs) {
          const record = docSnap.data() as DailyBackupRecord;
          if (record && record.id && record.snapshot) {
            await DB.upsertDailyBackupRecord({ ...record, syncedToFirestore: true });
          }
        }
      },
      (err) => {
        if (String(err?.code || err).includes('resource-exhausted')) {
          this.status = 'quota';
          this.stopRealtimeListener();
          this.notify();
        }
      }
    );
  }

  // (2026-07-13) Apply live snapshot text instantly then resolve media; was media-blocked
  private async applyIncomingRealtimeSnapshot(
    data: BackupSnapshot & { updatedAt?: number }
  ): Promise<void> {
    const remoteTime = data.exportedAt || data.updatedAt || 0;
    this.isApplyingRemoteSnapshot = true;
    await DB.restoreSnapshot(data);
    if (remoteTime > 0) {
      localStorage.setItem('ok_sync_baseline', String(remoteTime));
    }
    this.isApplyingRemoteSnapshot = false;
    this.status = 'cloud-live';
    this.notify();
    void this.resolveMediaUrls(data).then(async () => {
      this.isApplyingRemoteSnapshot = true;
      await DB.restoreSnapshot(data);
      this.isApplyingRemoteSnapshot = false;
    });
  }

  startRealtimeListener(): void {
    if (!this.db || this.status === 'quota') return;
    this.stopRealtimeListener();
    const docRef = doc(this.db, 'couples', 'jp_zea_vault');
    this.unsubscribeSnapshot = onSnapshot(
      docRef,
      async (snap) => {
        // (2026-07-13) Queue live snapshots arriving mid-push instead of dropping them
        if (!snap.exists() || snap.metadata.hasPendingWrites) return;
        const data = snap.data() as BackupSnapshot & { updatedAt?: number };
        if (this.isSyncing) {
          this.pendingRemoteSnapshot = data;
          return;
        }
        await this.applyIncomingRealtimeSnapshot(data);
      },
      (err) => {
        if (String(err?.code || err).includes('resource-exhausted')) {
          this.status = 'quota';
          this.stopRealtimeListener();
          this.notify();
        }
      }
    );
  }

  stopRealtimeListener(): void {
    if (this.unsubscribeSnapshot) {
      this.unsubscribeSnapshot();
      this.unsubscribeSnapshot = null;
    }
    if (this.unsubscribeDailyBackups) {
      this.unsubscribeDailyBackups();
      this.unsubscribeDailyBackups = null;
    }
  }
}

export const syncManager = new FirebaseSyncManager();

// (2026-07-13) Clean up live Firestore listeners on Vite HMR reload; was leaking
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    syncManager.stopRealtimeListener();
  });
}
