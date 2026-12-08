import { createUndoAction } from './undo-action.mjs'
import { createBatchAction } from './batch-action.mjs'
import { createDropImports } from './drop-import.mjs'
import { createPreflightSessions } from './preflight-sessions.mjs'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, protocol, session, shell, systemPreferences } from 'electron'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createAppearanceStore } from './appearance-store.mjs'
import { createAppearanceOperations, fontImportMessage } from './appearance-operations.mjs'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { readDoubleClickDelayMs } from './double-click.mjs'
import { createDocumentProtocolHandler, DOCUMENT_SCHEME, documentUrl } from './document-protocol.mjs'
import { assertAllowedBridgeRequest } from './ipc-policy.mjs'
import { acquireSingleInstance } from './single-instance.mjs'
import { configureAcceptanceProfile } from './acceptance-profile.mjs'
import { configureProjectUserData } from './user-data.mjs'
import { checkFrontend, startupFailure } from './startup-checks.mjs'
import { createMainLogger, copyLegacyMainLogs } from './diagnostics.mjs'
import { ensureInstanceIdentity } from './instance-identity.mjs'
import { createApiBaseResolver } from './api-base.mjs'
import { createMutationGate, createSensitiveActions, isTrustedSender } from './sensitive-actions.mjs'
import { businessError, userError, notificationFromError, createFatalReporter } from './user-errors.mjs'
import { safeImportErrors } from './import-details.mjs'
import { normalizeFolderPageParams } from './src/pagination.js'

protocol.registerSchemesAsPrivileged([
  {
    scheme: DOCUMENT_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }
])

const electronDir = path.dirname(fileURLToPath(import.meta.url))
const projectDir = process.env.BOOKMANAGER_PROJECT_DIR || path.resolve(electronDir, '..')
const acceptanceProfile = configureAcceptanceProfile(app, process.env, path.resolve(electronDir, '..'))
const staticDir = path.join(projectDir, 'electron', 'dist')
const appIcon = path.join(projectDir, 'book.png')
const token = randomBytes(32).toString('hex')
let bridge = null
let bridgeUrl = null
let mainLogHome = null
let mainWindow = null
let navigationGeneration = 0
let quitting = false
const reportFatal = createFatalReporter((title, msg) => dialog.showErrorBox(title, msg))
const primaryInstance = acquireSingleInstance(app, () => mainWindow)
if (primaryInstance && !acceptanceProfile) {
  try { configureProjectUserData(app, projectDir) }
  catch (error) {
    console.error('Application data migration failed:', error)
    dialog.showErrorBox('应用数据迁移失败', '无法安全迁移应用数据，原数据未删除。请检查项目文件夹权限和磁盘空间后重试。')
    app.exit(1)
    throw error
  }
}
// The backend publishes its dynamic loopback URL only through the ready event.
// bridgeUrl stays the source for page loading, navigation and document origins.
const resolveApiBase = createApiBaseResolver(() => bridgeUrl)
const appearanceStore = createAppearanceStore(app.getPath('userData'))
const appearanceOperations = createAppearanceOperations({ store: appearanceStore, log: logOperation })
const execFileAsync = promisify(execFile)
let systemFontCache = null
async function systemFonts(refresh = false) {
  if (systemFontCache && !refresh) return systemFontCache
  if (process.platform !== 'darwin') return []
  try {
    const command = pythonCommand()
    const { stdout } = await execFileAsync(command.executable, [...command.prefix, '-m', 'bookmanager.system_fonts'], { cwd: projectDir, timeout: 10000, maxBuffer: 1024 * 1024 })
    const names = JSON.parse(stdout)
    if (!Array.isArray(names)) throw new Error('invalid font list')
    systemFontCache = [...new Set(names.filter(name => typeof name === 'string' && name.length > 0 && name.length <= 256))].sort((a, b) => a.localeCompare(b))
    return systemFontCache
  } catch (error) { await appearanceOperations.systemFailure('list', error); return [] }
}
let systemFontLabelsCache = null
async function systemFontLabels(refresh = false) {
  if (systemFontLabelsCache && !refresh) return systemFontLabelsCache
  if (process.platform !== 'darwin') return {}
  try {
    const families = new Set(await systemFonts(refresh))
    const command = pythonCommand()
    const { stdout } = await execFileAsync(command.executable, [...command.prefix, '-m', 'bookmanager.system_fonts', '--localized'], { cwd: projectDir, timeout: 10000, maxBuffer: 1024 * 1024 })
    const values = JSON.parse(stdout)
    if (!values || typeof values !== 'object' || Array.isArray(values)) return {}
    systemFontLabelsCache = Object.fromEntries(Object.entries(values).filter(([name, label]) => families.has(name) && typeof label === 'string' && label.length > 0 && label.length <= 256))
    return systemFontLabelsCache
  } catch (error) { await appearanceOperations.systemFailure('list', error); return {} }
}
async function resolveSystemFont(family) {
  if (typeof family !== 'string' || family.length > 256 || !(await systemFonts()).includes(family)) return []
  try {
    const command = pythonCommand()
    const { stdout } = await execFileAsync(command.executable, [...command.prefix, '-m', 'bookmanager.system_fonts', '--resolve', family], { cwd: projectDir, timeout: 10000, maxBuffer: 32768 })
    const names = JSON.parse(stdout)
    return Array.isArray(names) ? [...new Set(names.filter(name => typeof name === 'string' && name.length > 0 && name.length <= 256))] : []
  } catch (error) { await appearanceOperations.systemFailure('resolve', error); return [] }
}
function trustedAppearance(event) {
  if (!isTrustedSender(event, mainWindow, bridgeUrl)) throw new Error('外观设置不可用')
}
ipcMain.handle('appearance:load', event => { trustedAppearance(event); return appearanceStore.load() })
ipcMain.handle('appearance:save', (event, value, intent) => { trustedAppearance(event); return appearanceOperations.save(value, ['theme', 'font'].includes(intent) ? intent : undefined) })
ipcMain.handle('appearance:list', event => { trustedAppearance(event); return appearanceStore.list() })
ipcMain.handle('appearance:bytes', (event, id) => { trustedAppearance(event); return appearanceStore.bytes(id) })
ipcMain.handle('appearance:remove', (event, id) => { trustedAppearance(event); return appearanceOperations.remove(id) })
ipcMain.handle('appearance:preview', (event, scope, kind, result) => { trustedAppearance(event); return appearanceOperations.preview(scope, kind, result) })
ipcMain.handle('appearance:apply-failure', event => { trustedAppearance(event); return appearanceOperations.applyFailure() })
ipcMain.handle('appearance:system-fonts', (event, refresh) => { trustedAppearance(event); return systemFonts(refresh === true) })
ipcMain.handle('appearance:system-font-labels', (event, refresh) => { trustedAppearance(event); return systemFontLabels(refresh === true) })
ipcMain.handle('appearance:resolve-system-font', (event, family) => { trustedAppearance(event); return resolveSystemFont(family) })
ipcMain.handle('appearance:import', async event => {
  trustedAppearance(event)
  const revision = navigationGeneration
  let selected
  try {
    selected = await dialog.showOpenDialog(mainWindow, { title: '导入字体', properties: ['openFile'], filters: [{ name: '字体', extensions: ['ttf', 'otf'] }] })
    if (revision !== navigationGeneration) throw new Error('外观设置会话已结束')
    trustedAppearance(event)
  } catch (error) {
    await appearanceOperations.importFailure(error)
    throw businessError({ error_type: 'font_import_failed', msg: fontImportMessage(error) })
  }
  if (selected.canceled || !selected.filePaths[0]) return null
  try { return await appearanceOperations.importFile(selected.filePaths[0]) }
  catch (error) { throw businessError({ error_type: 'font_import_failed', msg: fontImportMessage(error) }) }
})

function pythonCommand() {
  if (process.env.BOOKMANAGER_PYTHON) {
    return { executable: process.env.BOOKMANAGER_PYTHON, prefix: [] }
  }
  return process.platform === 'win32'
    ? { executable: 'py', prefix: ['-3'] }
    : { executable: 'python3', prefix: [] }
}

function bridgeFetch(pathname, options = {}) {
  return fetch(`${resolveApiBase()}${pathname}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) }
  }).catch(error => {
    console.error('BookManager bridge connection:', error)
    if (!quitting) reportFatal('backend', '程序异常', '后端服务连接失败，请重启软件')
    throw businessError(error, pathname, true)
  })
}

function startBridge() {
  const command = pythonCommand()
  const args = [
    ...command.prefix,
    '-m', 'bookmanager.startup',
    '--port', '0',
    '--static-dir', staticDir
  ]
  if (process.env.BOOKMANAGER_DATA_HOME) {
    args.push('--data-home', process.env.BOOKMANAGER_DATA_HOME)
  }
  bridge = spawn(command.executable, args, {
    cwd: projectDir,
    env: { ...process.env, BOOKMANAGER_BRIDGE_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  bridge.stderr.on('data', (chunk) => console.error(`BookManager bridge: ${chunk}`))
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error('BookManager bridge did not start in time')), 30000)
    bridge.stdout.on('data', (chunk) => {
      output += chunk.toString()
      const lines = output.split('\n')
      output = lines.pop()
      for (const line of lines) {
        try {
          const event = JSON.parse(line)
          if (event.event === 'startup-error') {
            clearTimeout(timer)
            console.error('Backend preflight failed:', event.error_type, 'diagnostics:', event.log_path)
            reject(startupFailure(event.error_type))
          }
          if (event.event === 'ready') {
            clearTimeout(timer)
            bridgeUrl = `http://127.0.0.1:${event.port}`
            resolve(event.dataHome)
          }
        } catch {
          // The bridge reserves stdout for one-line JSON lifecycle events.
        }
      }
    })
    bridge.once('error', (error) => {
      clearTimeout(timer)
      console.error('Python process could not start:', error)
      reject(error.code === 'ENOENT' ? startupFailure('python_missing') : error)
    })
    bridge.once('exit', (code) => {
      if (!bridgeUrl) {
        clearTimeout(timer)
        reject(new Error(`BookManager bridge exited before startup (${code ?? 'unknown'})`))
      } else if (!quitting) {
        console.error('Backend exited unexpectedly:', code)
        reportFatal('backend', '程序异常', '后端服务意外退出，请重启软件')
      }
    })
  })
}

async function responseJson(response, pathname) {
  const detail = await response.json().catch(error => { console.error('Invalid bridge response:', error); throw businessError(error, pathname) })
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) throw businessError('Invalid response envelope', pathname)
  if (!response.ok || detail.ok === false) {
    console.error('BookManager request failed:', pathname, response.status, pathname === '/api/import/folder' ? '[details redacted]' : detail)
    throw businessError('data' in detail ? detail : detail.msg || detail.error, pathname)
  }
  if (typeof detail.ok === 'boolean' && 'data' in detail) {
    if (detail.data === null || typeof detail.data !== 'object' || Array.isArray(detail.data)) throw businessError('Invalid response data', pathname)
    const data = { ...detail.data }
    if (pathname === '/api/import/folder') data.errors = safeImportErrors(data.errors)
    if (detail.level === 'warning') data._notification = notificationFromError(businessError(detail, pathname))
    return data
  }
  return detail
}

async function readJson(pathname) {
  return responseJson(await bridgeFetch(pathname), pathname)
}

async function postJson(pathname, payload = {}) {
  const result = await responseJson(await bridgeFetch(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }), pathname)
  if (pathname === '/api/settings/data/migrate' && typeof result.dataHome === 'string' && path.isAbsolute(result.dataHome)) mainLogHome = result.dataHome
  return result
}

async function logOperation(payload) {
  try {
    await postJson('/api/logs/events', payload)
  } catch (error) {
    console.error(`BookManager operation log: ${error instanceof Error ? error.message : error}`)
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 620,
    title: 'BookManager',
    icon: appIcon,
    webPreferences: {
      preload: path.join(electronDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  mainWindow.setMenu(Menu.getApplicationMenu())
  mainWindow.setMenuBarVisibility(true)
  mainWindow.webContents.on('render-process-gone', (_event, details) => { console.error('Renderer process exited:', details); if (!quitting) reportFatal('renderer', '界面异常', '界面进程意外退出，请重启软件') })
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) { navigationGeneration++; dropImports.clear(); preflightSessions.clear() } })
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!bridgeUrl || new URL(targetUrl).origin !== new URL(bridgeUrl).origin) event.preventDefault()
  })
  mainWindow.loadURL(bridgeUrl)
}

function sendRendererAction(action) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('menu-action', action)
  }
}

async function openItem(itemId, fallbackDocumentName = '') {
  const started = performance.now()
  let documentName = fallbackDocumentName
  try {
    const result = await readJson(`/api/items/${encodeURIComponent(itemId)}/open`)
    documentName = result.documentName
    const error = await shell.openPath(result.path)
    if (error) throw new Error(error)
    await logOperation({ event: 'file.open.default', message: '使用系统默认程序打开文件', documentName, result: 'success', durationMs: performance.now() - started })
    return true
  } catch (error) {
    await logOperation({ event: 'file.open.default', message: '使用系统默认程序打开文件', documentName, result: 'failure', error: error instanceof Error ? error.message : String(error), durationMs: performance.now() - started })
    if (notificationFromError(error).level === 'fatal') return false
    mainWindow?.webContents.send('business-error', { ...userError(error), title: '打开文件失败', msg: '无法使用系统默认程序打开文件，请检查文件关联和文件是否可读取', errorType: 'open_failed' })
    return false
  }
}

async function showItemLocation(itemId, fallbackDocumentName = '') {
  const started = performance.now()
  let documentName = fallbackDocumentName
  try {
    const result = await readJson(`/api/items/${encodeURIComponent(itemId)}/location`)
    documentName = result.documentName
    shell.showItemInFolder(result.path)
    await logOperation({ event: 'file.show_underlying', message: '在文件管理器中显示底层文件', documentName, result: 'success', durationMs: performance.now() - started })
    return true
  } catch (error) {
    await logOperation({ event: 'file.show_underlying', message: '在文件管理器中显示底层文件', documentName, result: 'failure', error: error instanceof Error ? error.message : String(error), durationMs: performance.now() - started })
    if (notificationFromError(error).level === 'fatal') return false
    mainWindow?.webContents.send('business-error', { ...userError(error), title: '打开底层位置失败', msg: '无法打开文件所在位置，请检查文件是否存在及访问权限', errorType: 'location_failed' })
    return false
  }
}

function installApplicationMenu() {
  const action = (name) => () => sendRendererAction({ name })
  const template = [
    {
      label: '添加',
      submenu: [
        { label: '导入文件', click: action('import-file') },
        { label: '添加文件夹', click: action('add-folder') }
      ]
    },
    { label: '新建文件夹', click: action('create-folder') },
    {
      label: '打开',
      submenu: [
        { label: '打开文件', click: action('open-selected') },
        { label: '打开底层', click: action('show-location-selected') }
      ]
    },
    { label: '按规则重命名', click: action('rename-selected') },
    { label: '保存改动', click: action('save-text') },
    { label: '爬取系列', click: action('crawl') },
    {
      label: '设置',
      submenu: [
        { label: '主题', click: action('appearance') },
        { label: '数据位置', click: action('data-location') },
        { label: '缓存管理', click: action('cache-settings') }
      ]
    },
    {
      label: '帮助',
      submenu: [
        { label: '功能介绍', click: action('help') },
        { label: '快捷键', click: action('shortcuts') }
      ]
    },
    { label: '搜索', click: action('search') }
  ]
  const applicationMenu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(applicationMenu)
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setMenu(applicationMenu)
}

ipcMain.handle('bridge:tree', () => readJson('/api/tree'))
ipcMain.handle('bridge:folder', (_event, folderId) => readJson(`/api/folders/${encodeURIComponent(folderId)}/contents`))
ipcMain.handle('bridge:folder-page', (_event, folderId, offset, limit) => {
  // The renderer only gets paged contents through this handler; the main process
  // owns the query string so the generic bridge path allow-list stays untouched.
  const page = normalizeFolderPageParams(folderId, offset, limit)
  return readJson(`/api/folders/${page.folderId}/contents?offset=${page.offset}&limit=${page.limit}`)
})
ipcMain.handle('bridge:document-url', (_event, documentId) => {
  if (!bridgeUrl) throw new Error('BookManager bridge is not ready')
  return documentUrl(documentId)
})
ipcMain.handle('ui:double-click-delay', () => readDoubleClickDelayMs(systemPreferences))
ipcMain.handle('bridge:open-document', (_event, itemId, documentName) => openItem(itemId, documentName))
ipcMain.handle('bridge:show-location', (_event, itemId, documentName) => showItemLocation(itemId, documentName))
ipcMain.handle('clipboard:copy-file-name', (_event, name) => clipboard.writeText(path.parse(String(name || '')).name))
ipcMain.handle('clipboard:read-text', () => clipboard.readText())
ipcMain.handle('clipboard:write-text', (_event, text) => clipboard.writeText(String(text || '')))
const mutationGate = createMutationGate()
async function privateDropRequest(pathname, payload) {
  let response
  try {
    response = await bridgeFetch(pathname, payload === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-BookManager-Drop': '1' }, body: JSON.stringify(payload)
    })
    const envelope = await response.json()
    // Folder import can create its root even when every file is skipped.
    if (pathname === '/api/import/folder' && response.ok && envelope?.error_type === 'import_failed' && Number(envelope?.stats?.failed) > 0) return { errors: ['部分内容无法导入'] }
    if (!response.ok || !envelope?.ok || !envelope.data || typeof envelope.data !== 'object') {
      const code = typeof envelope?.error_type === 'string' && /^[a-z_]{1,80}$/.test(envelope.error_type) ? envelope.error_type : 'import_unknown'
      throw Object.assign(new Error('导入操作失败，请检查来源和目标。'), { code })
    }
    return envelope.data
  } catch (error) {
    if (error?.code && /^[a-z_]{1,80}$/.test(error.code)) throw error
    throw Object.assign(new Error('导入结果暂时无法确认。'), { code: 'import_unknown' })
  }
}
const dropImports = createDropImports({ post: (pathname, payload) => privateDropRequest(pathname, payload), read: pathname => privateDropRequest(pathname) })
const preflightSessions = createPreflightSessions({ post: (pathname, payload) => privateDropRequest(pathname, payload), read: pathname => privateDropRequest(pathname) })
ipcMain.handle('preflight:select', async (event, kind) => {
  if (!isTrustedSender(event, mainWindow, bridgeUrl) || !['file', 'folder'].includes(kind)) throw new Error('预检不可用')
  const revision = navigationGeneration
  const selected = await dialog.showOpenDialog(mainWindow, { title: kind === 'file' ? '选择要导入的文件' : '选择要添加的文件夹', properties: kind === 'file' ? ['openFile'] : ['openDirectory', 'createDirectory'] })
  if (revision !== navigationGeneration || !isTrustedSender(event, mainWindow, bridgeUrl)) throw new Error('预检会话已结束')
  if (selected.canceled || !selected.filePaths[0]) return null
  const source = selected.filePaths[0]
  if (process.platform === 'win32') return { path: source, legacy: true }
  const jobId = await preflightSessions.register([source])
  if (revision !== navigationGeneration || !isTrustedSender(event, mainWindow, bridgeUrl)) { await preflightSessions.release(jobId); throw new Error('预检会话已结束') }
  return { path: source, jobId }
})
ipcMain.handle('preflight:drop', async (event, batchId) => {
  if (!isTrustedSender(event, mainWindow, bridgeUrl)) throw new Error('预检不可用')
  const revision = navigationGeneration
  if (process.platform === 'win32') return { legacy: true }
  const sources = dropImports.sources(batchId)
  if (!sources.length) return { empty: true }
  const jobId = await preflightSessions.register(sources)
  if (revision !== navigationGeneration || !isTrustedSender(event, mainWindow, bridgeUrl)) { await preflightSessions.release(jobId); throw new Error('预检会话已结束') }
  return { jobId }
})
for (const operation of ['progress', 'cancel', 'release']) {
  ipcMain.handle('preflight:' + operation, (event, jobId) => {
    if (!isTrustedSender(event, mainWindow, bridgeUrl)) throw new Error('预检不可用')
    return preflightSessions[operation](jobId)
  })
}
function trustedDrop(event) { if (!isTrustedSender(event, mainWindow, bridgeUrl)) throw new Error('导入操作不可用。') }
for (const [channel, operation] of [
  ['drop:register', 'register'], ['drop:candidate', 'candidate'], ['drop:metadata', 'metadata'],
  ['drop:execute', 'execute'], ['drop:status', 'status'], ['drop:cancel', 'cancel'], ['drop:release', 'release']
]) {
  ipcMain.handle(channel, (event, ...args) => {
    trustedDrop(event)
    const revision = navigationGeneration
    const run = () => {
      if (revision !== navigationGeneration || !isTrustedSender(event, mainWindow, bridgeUrl)) throw new Error('导入操作不可用。')
      return dropImports[operation](...args)
    }
    if (operation === 'execute') return mutationGate.normal(run).catch(error => {
      const code = error?.code
      if (code === 'library_changed' || code === 'target_missing') return { state: 'blocked', reason: code }
      // A posted directory may already have had side effects.
      if (code === 'import_cancelled') return { state: 'partial' }
      if (!code || code === 'import_unknown') return { state: 'unknown' }
      return { state: 'failed', reason: code === 'unsupported_format' ? 'unsupported_format' : 'import_failed' }
    })
    if (operation === 'cancel') return mutationGate.normal(run, { cancellation: true })
    return run()
  })
}
const sensitiveAction = createSensitiveActions({
  trusted: event => isTrustedSender(event, mainWindow, bridgeUrl),
  generation: () => navigationGeneration,
  select: async (kind, title) => {
    const result = await dialog.showOpenDialog(mainWindow, { title, properties: kind === 'file' ? ['openFile'] : ['openDirectory', 'createDirectory'] })
    return result.canceled ? null : result.filePaths[0]
  },
  confirm: async (title, message) => {
    const result = await dialog.showMessageBox(mainWindow, { type: 'warning', title, message, buttons: ['取消', '继续'], defaultId: 0, cancelId: 0, noLink: true })
    return result.response === 1
  },
  post: postJson,
  read: readJson
})
ipcMain.handle('bridge:sensitive-action', (event, action, id) => {
  if (!isTrustedSender(event, mainWindow, bridgeUrl)) throw new TypeError('Untrusted sender')
  const revision = navigationGeneration
  return mutationGate.sensitive(() => {
    if (revision !== navigationGeneration) throw new TypeError('Untrusted sender')
    return sensitiveAction(event, action, id)
  })
})

ipcMain.handle('bridge:batch', createBatchAction({
  trusted: event => isTrustedSender(event, mainWindow, bridgeUrl),
  generation: () => navigationGeneration, gate: mutationGate, post: postJson,
  confirm: async (title, message) => {
    const result = await dialog.showMessageBox(mainWindow, { type: 'warning', title, message, buttons: ['取消', '继续'], defaultId: 0, cancelId: 0, noLink: true })
    return result.response === 1
  }
}))

ipcMain.handle('bridge:undo', createUndoAction({
  trusted: event => isTrustedSender(event, mainWindow, bridgeUrl),
  generation: () => navigationGeneration,
  gate: mutationGate,
  post: postJson
}))

ipcMain.handle('bridge:get', (_event, pathname) => {
  assertAllowedBridgeRequest('GET', pathname)
  return readJson(pathname)
})
ipcMain.handle('bridge:post', (_event, pathname, payload) => {
  assertAllowedBridgeRequest('POST', pathname, payload || {})
  return mutationGate.normal(() => postJson(pathname, payload || {}), {
    cancellation: /^\/api\/import\/folder\/cancel\/[A-Za-z0-9_-]{1,80}$/.test(pathname)
  })
})
ipcMain.handle('dialog:select-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { title: '选择要导入的文件', properties: ['openFile'] })
  return result.canceled ? null : result.filePaths[0]
})
ipcMain.handle('dialog:select-folder', async (_event, title = '选择文件夹') => {
  const result = await dialog.showOpenDialog(mainWindow, { title: String(title), properties: ['openDirectory', 'createDirectory'] })
  return result.canceled ? null : result.filePaths[0]
})

if (primaryInstance) app.whenReady().then(async () => {
  try {
    app.setName('BookManager')
    const diagnosticsHome = path.join(app.getPath('userData'), 'diagnostics')
    process.env.BOOKMANAGER_DIAGNOSTIC_HOME = diagnosticsHome
    const originalError = console.error.bind(console)
    const persistError = createMainLogger(() => mainLogHome || diagnosticsHome, { token })
    console.error = (...values) => { persistError(...values); originalError(...values) }
    process.on('uncaughtException', error => { console.error('Uncaught main-process error:', error); reportFatal('main', '程序异常', '程序发生严重错误，请保存可保存的内容并重启软件') })
    process.on('unhandledRejection', error => { console.error('Unhandled main-process rejection:', error); reportFatal('main', '程序异常', '程序发生严重错误，请保存可保存的内容并重启软件') })
    // Diagnostics are ready before the identity is read so failures below are
    // persisted. The ID stays in the main process: it is not written to the
    // library database, sent to the renderer, or attached to the ready event.
    await ensureInstanceIdentity(app.getPath('userData'))
    await checkFrontend(staticDir, path.join(projectDir, 'electron'))
    if (process.platform === 'darwin' && app.dock) app.dock.setIcon(appIcon)
    const readyDataHome = await startBridge()
    if (typeof readyDataHome !== 'string' || !path.isAbsolute(readyDataHome)) throw new Error('Invalid backend data home')
    mainLogHome = readyDataHome
    try { copyLegacyMainLogs(diagnosticsHome, mainLogHome) }
    catch (error) { console.error('Could not copy earlier main diagnostics:', error) }
    protocol.handle(DOCUMENT_SCHEME, createDocumentProtocolHandler(async (documentId, range) => {
      const upstream = await bridgeFetch(
        `/api/documents/${encodeURIComponent(documentId)}/content`,
        range ? { headers: { Range: range } } : {}
      )
      const headers = new Headers(upstream.headers)
      headers.delete('cross-origin-resource-policy')
      headers.set('access-control-allow-origin', bridgeUrl)
      return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers })
    }))
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
    installApplicationMenu()
    createWindow()
  } catch (error) {
    console.error(error)
    const failure = notificationFromError(error)
    const startup = failure.level === 'fatal' ? failure : notificationFromError(startupFailure())
    reportFatal('startup', startup.title, startup.msg)
    app.quit()
  }
})

app.on('window-all-closed', () => app.quit())
app.on('before-quit', (event) => {
  if (quitting) {
    if (bridge && !bridge.killed) bridge.kill()
    return
  }
  if (bridge && !bridge.killed) {
    event.preventDefault()
    quitting = true
    readJson('/api/shutdown')
      .catch((error) => console.error(`BookManager shutdown: ${error}`))
      .finally(() => app.quit())
  }
})
