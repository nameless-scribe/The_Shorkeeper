import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import { app, BrowserWindow, dialog, powerMonitor } from 'electron';
import {
  registerAppearanceAssetProtocol,
  registerAppearanceAssetScheme,
} from './protocol/appearance-assets';
import { configureSkillsPaths } from '../src/skills/paths';
import { configureDbRuntime } from '../src/db/runtime-paths';
import { bootstrapDataLayout } from '../src/config/bootstrap-data-layout';
import { registerAgentIpc } from './ipc/agent';
import { registerSessionIpc } from './ipc/session';
import { registerProfileIpc } from './ipc/profile';
import { registerPersonaIpc } from './ipc/persona';
import { registerAppearanceIpc } from './ipc/appearance';
import { registerWorldbookIpc } from './ipc/worldbook';
import { registerMemoryIpc } from './ipc/memory';
import { registerStatsIpc } from './ipc/stats';
import { registerPresenceIpc } from './ipc/presence';
import { orbitConnection, registerOrbitIpc } from './ipc/orbit';
import { registerWindowIpc } from './ipc/window';
import { registerTasksIpc } from './ipc/tasks';
import { registerUserTasksIpc } from './ipc/user-tasks';
import { registerStewardIpc } from './ipc/steward';
import { registerProactivityIpc } from './ipc/proactivity';
import { registerTranscriptsIpc } from './ipc/transcripts';
import {
  shutdownProactivityRuntime,
  startProactivityRuntime,
  wakeProactivityRuntime,
} from './proactivity/runtime';
import { applyDailyStewardSchedule } from '../src/config/daily-steward';
import { initDatabase, closeDatabaseAsync } from '../src/db';
import { setDatabaseReady } from '../src/db/state';
import { restoreActiveSession } from '../src/session/active';
import {
  createTray,
  hideAllWindowsToTray,
  isAppQuitting,
  setAppQuitting,
  shouldMinimizeToTray,
} from './tray';
import { attachMainPanelDockSync, syncDockVisibility } from './dock/visibility';
import { getWindowManager } from './windows/manager';
import { emitInitialState } from './state/presence';
import { setTaskChangeHandler } from '../src/scheduler/task-events';
import { registerWorkspaceIpc } from './ipc/workspace';
import { registerDockIpc } from './ipc/dock';
import {
  registerDocumentsIpc,
  scheduleAutomaticDocumentSync,
  shutdownDocumentsRuntime,
} from './ipc/documents';
import { registerEmbeddingIpc } from './ipc/embedding';
import { registerMcpIpc, initMcpOnStartup } from './ipc/mcp';
import { registerSkillsIpc } from './ipc/skills';
import { registerModelIpc } from './ipc/model';
import { registerPerformanceIpc } from './ipc/performance';
import { registerPluginsIpc } from './ipc/plugins';
import { registerWebSearchIpc } from './ipc/web-search';
import { registerVoiceIpc, shutdownVoiceRuntime } from './ipc/voice';
import { registerAsrIpc } from './ipc/asr';
import { registerDataSourcesIpc, shutdownDataSourceConnectors } from './ipc/datasources';
import { registerVisionIpc } from './ipc/vision';
import { registerErpIpc } from './ipc/erp';
import { configureErpConnectionService, shutdownErpConnectionService } from './erp/service';
import { registerPermissionIpc, requestPermissionConfirm } from './ipc/permission';
import { cancelAllPendingQuestions, registerAskIpc, requestUserAnswerViaWindow } from './ipc/ask';
import { setUserQuestionResponder } from '../src/agent/user-questions';
import { registerUpdateIpc } from './ipc/update';
import { initAutoUpdater, shutdownAutoUpdaterRuntime } from './update/auto-updater';
import { configureAppIdentity } from './app-icon';
import { showSplashWindow, closeSplashWindow } from './windows/splash';
import { setPermissionConfirmer } from '../src/agent/permissions';
import { installElectronPdfRenderer, shutdownPdfPrintRuntime } from './print/markdown-to-pdf';
import { recoverInterruptedRuntimeState } from '../src/runtime/startup-recovery';
import { shutdownPendingSessionWork } from '../src/agent/session-background';
import {
  abortAllSessionRuns,
  awaitSessionRunsIdle,
  beginSessionRunShutdown,
} from '../src/agent/session-run-lock';
import { cancelAllPendingPermissions } from './ipc/permission';
import { reloadScheduler, startScheduler, stopScheduler } from './scheduler/cron';
import { broadcastTasksUpdated } from './tasks/events';
import { coordinateRuntimeShutdown } from '../src/runtime/shutdown-coordinator';
import { bindPowerLifecycle } from '../src/runtime/power-lifecycle';
import { installSingleInstanceGuard } from '../src/runtime/single-instance';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Set Chromium paths before requesting the single-instance lock. A test profile takes precedence.
const devRoot = !app.isPackaged && (app.commandLine.getSwitchValue('user-data-dir')
  || process.env.SHOREKEEPER_DEV_ROOT?.trim());
if (devRoot && path.isAbsolute(devRoot)) {
  for (const name of ['userData', 'sessionData', 'crashDumps', 'logs'] as const) {
    const dir = name === 'userData' ? devRoot : path.join(devRoot, name);
    mkdirSync(dir, { recursive: true });
    app.setPath(name, dir);
  }
  app.commandLine.appendSwitch('disk-cache-dir', path.join(devRoot, 'cache'));
  process.env.SHOREKEEPER_DB_DIR ??= path.join(devRoot, 'data');
  process.env.SHOREKEEPER_DB_PATH ??= path.join(process.env.SHOREKEEPER_DB_DIR, 'shorekeeper.db');
  process.env.SHOREKEEPER_WORKSPACE_DIR ??= path.join(devRoot, 'workspace');
}

function loadEnvFiles(): void {
  const candidates = [
    path.join(process.cwd(), '.env'),
    path.join(app.getPath('userData'), '.env'),
    path.join(app.getAppPath(), '.env'),
  ];
  for (const envPath of candidates) {
    config({ path: envPath, override: false });
  }
}

configureSkillsPaths({
  isPackaged: app.isPackaged,
  appPath: app.getAppPath(),
  resourcesPath: process.resourcesPath,
});

configureDbRuntime({
  isPackaged: app.isPackaged,
  appPath: app.getAppPath(),
  resourcesPath: process.resourcesPath,
});

registerAppearanceAssetScheme();

configureAppIdentity();

const SPLASH_MIN_MS = 2200;
const SHUTDOWN_GRACE_MS = 5000;
let shutdownReady = false;
let shutdownPromise: Promise<void> | null = null;
let startupSplashFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let startupVisibilityTimer: ReturnType<typeof setTimeout> | null = null;
let removePowerLifecycle: (() => void) | null = null;
let primaryStartupComplete = false;
let revealChatAfterStartup = false;

function revealPrimaryChatWindow(): void {
  if (!primaryStartupComplete) {
    revealChatAfterStartup = true;
    return;
  }
  if (isAppQuitting()) return;
  getWindowManager().show('chat');
}

const ownsSingleInstanceLock = installSingleInstanceGuard({
  requestLock: () => app.requestSingleInstanceLock(),
  onSecondInstance: (handler) => app.on('second-instance', handler),
  quit: () => app.quit(),
}, revealPrimaryChatWindow);

function clearStartupTimers(): void {
  if (startupSplashFallbackTimer) clearTimeout(startupSplashFallbackTimer);
  if (startupVisibilityTimer) clearTimeout(startupVisibilityTimer);
  startupSplashFallbackTimer = null;
  startupVisibilityTimer = null;
  removePowerLifecycle?.();
  removePowerLifecycle = null;
}

async function settleRuntimeForShutdown(): Promise<void> {
  // 先让星环停止心跳并尝试断开，与其他服务并行收尾，关闭运行环境前再等待其结束。
  const orbitStopped = orbitConnection.shutdown();
  try {
    await shutdownErpConnectionService();
  } catch (error) {
    console.error('[shutdown] ERP 浏览器停止失败:', error instanceof Error ? error.message : error);
  }
  try {
    // 先停主动服务：取消定时器并等待当前采集周期结束，避免关库后仍有写入。
    await shutdownProactivityRuntime(SHUTDOWN_GRACE_MS);
  } catch (error) {
    console.error('[shutdown] 主动服务停止失败:', error instanceof Error ? error.message : error);
  }
  // 正在打印的隐藏窗口随之销毁，对应的 gen_pdf 调用会以错误结束，不会留下半成品
  // P7：先关数据源连接池，避免退出时还有查询挂在远端
  try {
    await shutdownDataSourceConnectors();
  } catch (error) {
    console.error('[shutdown] 数据源连接池关闭失败:', error instanceof Error ? error.message : error);
  }
  const printing = shutdownPdfPrintRuntime();
  if (printing) console.warn(`[shutdown] 中止 ${printing} 个进行中的 PDF 渲染`);
  await orbitStopped;
  const result = await coordinateRuntimeShutdown({
    beginSessionRunShutdown,
    cancelAllPendingPermissions,
    cancelAllPendingQuestions,
    abortAllSessionRuns,
    shutdownVoiceRuntime,
    shutdownAutoUpdaterRuntime,
    clearStartupTimers,
    awaitSessionRunsIdle,
    shutdownPendingSessionWork,
    shutdownDocumentsRuntime,
    closeDatabase: closeDatabaseAsync,
  }, SHUTDOWN_GRACE_MS);
  if (!result.runsIdle || !result.backgroundIdle || !result.ragIdle) {
    console.warn('[shutdown] 部分运行时任务未在宽限期内结束，将继续关闭数据库');
  }
  for (const error of result.errors) {
    console.error(`[shutdown] 清理失败: ${error}`);
  }
  if (!result.databaseClosed) {
    console.error('[shutdown] 数据库未能完成关闭');
  }
}

function attachTrayCloseBehavior(win: BrowserWindow): void {
  win.on('close', (event) => {
    if (isAppQuitting()) return;
    if (shouldMinimizeToTray()) {
      event.preventDefault();
      getWindowManager().hideWindow(win);
    }
  });
}

if (ownsSingleInstanceLock) app.whenReady().then(async () => {
  registerAppearanceAssetProtocol();
  showSplashWindow();
  const splashStartedAt = Date.now();

  loadEnvFiles();
  const layout = bootstrapDataLayout(app.getPath('userData'));
  configureErpConnectionService(app.getPath('userData'));
  if (layout.usedFallback) {
    console.warn(
      `[data] 无法在首选数据目录创建文件（${layout.fallbackReason ?? '未知原因'}），已改用 ${layout.databaseDir}`,
    );
  } else {
    console.info(`[data] 数据目录: ${layout.databaseDir}`);
  }

  let databaseOk = false;
  try {
    await initDatabase();
    restoreActiveSession();
    databaseOk = true;
    setDatabaseReady(true);
    // 进程刚启动，此时不存在活动工作：上次遗留的非终态记录必须先统一收口。
    const recovered = recoverInterruptedRuntimeState();
    if (recovered.audioTranscripts) {
      console.log(`[startup] 收口 ${recovered.audioTranscripts} 条中断的转写记录`);
    }
    if (recovered.queryRuns) {
      console.log(`[startup] 收口 ${recovered.queryRuns} 条中断的数据源查询记录`);
    }
    if (recovered.erpBatches.batches) {
      console.log(`[startup] 收口 ${recovered.erpBatches.batches} 个中断的 ERP 报工批次，其中 ${recovered.erpBatches.unknownSubmissions} 条结果待核验`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('数据库初始化失败:', err);
    setDatabaseReady(false, message);
    await dialog.showMessageBox({
      type: 'error',
      title: 'The Shorekeeper — 数据库错误',
      message: '数据库初始化失败，应用无法安全启动。',
      detail: `${message}\n\n请退出应用后检查数据库健康状态和目录权限。请勿直接删除主库；必要时应从已校验备份恢复。`,
      buttons: ['退出'],
      defaultId: 0,
    });
    app.quit();
    return;
  }

  registerWindowIpc();
  registerPresenceIpc();
  registerUpdateIpc();

  if (databaseOk) {
    registerOrbitIpc();
    registerAgentIpc();
    registerSessionIpc();
    registerProfileIpc();
    registerPersonaIpc();
    registerAppearanceIpc();
    registerWorldbookIpc();
    registerMemoryIpc();
    registerStatsIpc();
    registerTasksIpc();
    registerUserTasksIpc();
    registerStewardIpc();
    registerProactivityIpc();
    registerTranscriptsIpc();
    await registerWorkspaceIpc();
    registerDockIpc();
    await registerDocumentsIpc();
    registerEmbeddingIpc();
    registerMcpIpc();
    registerSkillsIpc();
    registerModelIpc();
    registerPerformanceIpc();
    registerPluginsIpc();
    registerWebSearchIpc();
    registerVoiceIpc();
    registerAsrIpc();
    registerDataSourcesIpc();
    registerVisionIpc();
    registerErpIpc();
    registerPermissionIpc();
    setPermissionConfirmer(requestPermissionConfirm);
    // ask_user 弹窗（P6.1）：与权限确认同一注入方式
    registerAskIpc();
    setUserQuestionResponder(requestUserAnswerViaWindow);
    // gen_pdf 走隐藏窗口 printToPDF；src/ 不引用 Electron，实现由这里注入
    installElectronPdfRenderer();

    await initMcpOnStartup().catch((err) => {
      console.error('[mcp] 启动加载失败:', err);
    });

    setTaskChangeHandler(() => {
      reloadScheduler();
      broadcastTasksUpdated();
    });

    // 设置里开启了每日管家但任务缺失（如旧版本升级）时补齐；正常情况下无变化。
    try {
      applyDailyStewardSchedule();
    } catch (err) {
      console.error('[steward] 每日管家任务同步失败:', err);
    }
    startScheduler();
    // 启动后延迟做一次有界校对，不阻塞首窗；唤醒后再做局部校对。
    startProactivityRuntime();
    removePowerLifecycle = bindPowerLifecycle(powerMonitor, {
      // 保留安静时段推迟的执行，唤醒时先校对设备授权与序号。
      suspend: () => {
        orbitConnection.suspend();
        stopScheduler({ keepDeferred: true });
      },
      resume: () => {
        if (isAppQuitting()) return;
        orbitConnection.wake();
        reloadScheduler();
        wakeProactivityRuntime();
        getWindowManager().reconcileVisibility();
        void scheduleAutomaticDocumentSync().catch((error) => {
          console.warn('[rag] 唤醒后的自动来源检查失败:', error instanceof Error ? error.message : error);
        });
      },
    });
  }

  createTray();

  const manager = getWindowManager();
  const chatWin = manager.create('chat', { showOnReady: false });
  attachTrayCloseBehavior(chatWin);

  let splashFinished = false;
  const cleanupSplashListeners = () => {
    if (!chatWin.isDestroyed()) chatWin.removeListener('ready-to-show', onStartupReady);
    if (!chatWin.webContents.isDestroyed()) {
      chatWin.webContents.removeListener('did-finish-load', onStartupReady);
    }
    if (startupSplashFallbackTimer) {
      clearTimeout(startupSplashFallbackTimer);
      startupSplashFallbackTimer = null;
    }
  };
  const finishStartupSplash = async () => {
    if (splashFinished) return;
    splashFinished = true;
    cleanupSplashListeners();

    const elapsed = Date.now() - splashStartedAt;
    const waitMs = Math.max(0, SPLASH_MIN_MS - elapsed);
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    await closeSplashWindow();
    if (!isAppQuitting()) manager.show('chat');
  };
  const onStartupReady = () => {
    void finishStartupSplash();
  };

  const scheduleStartupSplashFinish = () => {
    if (chatWin.isDestroyed()) {
      void finishStartupSplash();
      return;
    }

    chatWin.once('ready-to-show', onStartupReady);

    if (!chatWin.webContents.isLoading()) {
      void finishStartupSplash();
    } else {
      chatWin.webContents.once('did-finish-load', onStartupReady);
    }

    // 兜底：避免 ready-to-show 未触发时 Splash 一直停留
    startupSplashFallbackTimer = setTimeout(() => {
      startupSplashFallbackTimer = null;
      void finishStartupSplash();
    }, 10_000);
  };

  scheduleStartupSplashFinish();

  for (const kind of ['status', 'schedule'] as const) {
    attachTrayCloseBehavior(manager.create(kind, { showOnReady: false }));
  }

  attachMainPanelDockSync();
  syncDockVisibility();

  // 启动后若聊天窗标记为打开但实际不可见，尝试恢复（常见于换显示器或 bounds 异常）
  startupVisibilityTimer = setTimeout(() => {
    startupVisibilityTimer = null;
    if (!isAppQuitting()) getWindowManager().reconcileVisibility();
  }, 1500);

  emitInitialState();
  initAutoUpdater();
  primaryStartupComplete = true;
  if (revealChatAfterStartup) {
    revealChatAfterStartup = false;
    manager.show('chat');
  }
});

if (ownsSingleInstanceLock) app.on('window-all-closed', () => {
  if (shouldMinimizeToTray()) {
    hideAllWindowsToTray();
    return;
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

if (ownsSingleInstanceLock) app.on('before-quit', (event) => {
  setAppQuitting();
  stopScheduler();
  if (shutdownReady) return;

  event.preventDefault();
  if (shutdownPromise) return;

  shutdownPromise = settleRuntimeForShutdown()
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[shutdown] 运行时清理失败: ${message}`);
    })
    .finally(() => {
      shutdownReady = true;
      app.quit();
    });
});

if (ownsSingleInstanceLock) app.on('activate', () => {
  if (managerHasVisibleWindows()) {
    return;
  }
  getWindowManager().show('chat');
});

function managerHasVisibleWindows(): boolean {
  return getWindowManager().isAnyPanelShown();
}
