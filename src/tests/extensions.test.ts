/**
 * ← tests/test_extension_manager.py（ExtensionManagerSecurityTests）语义等价移植 + 扩展：
 * 名称正则注入拒绝、realpath 遏制、git 参数列表执行（绝不 shell）、
 * ZIP 安装（manifest 结构/自定义名/Zip-Slip）、镜像改写、扫描/移动/改名/复制/删除。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { unzipSync, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EXTENSION_NAME_RE,
  ExtensionManager,
  __resetExtensionManagerForTests,
  extensionDisplayFields,
  getExtensionManager,
  isPathUnder,
  safeExtensionPath,
  validateExtensionName,
  validateServerPluginName,
  type GitRunnerResult,
} from '../services/extensions'
import { realpathBestEffort } from '../services/atomicFs'

let baseDir: string
let gitRunnerCalls: { args: string[]; cwd: string }[]

/** git 执行 mock：记录参数；按脚本预设副作用（创建目标目录） */
function makeGitRunner(script: (args: string[]) => GitRunnerResult | void): {
  run: (args: string[], cwd: string) => Promise<GitRunnerResult>
} {
  return {
    run: async (args, cwd) => {
      gitRunnerCalls.push({ args, cwd })
      const result = script(args)
      return result ?? { ok: true, exitCode: 0, stdout: '', stderr: '' }
    },
  }
}

function makeManager(options: Partial<ConstructorParameters<typeof ExtensionManager>[0]> = {}): ExtensionManager {
  return new ExtensionManager({
    baseDir,
    getMirror: () => 'github',
    gitRunner: async (args, cwd) => {
      gitRunnerCalls.push({ args, cwd })
      return { ok: true, exitCode: 0, stdout: '', stderr: '' }
    },
    ...options,
  })
}

/** ST 已安装的目录骨架（_check_st_installed 需要 package.json + server.js） */
function setupInstalledSt(): void {
  const stDir = join(baseDir, 'SillyTavern')
  mkdirSync(join(stDir, 'public/scripts/extensions/third-party'), { recursive: true })
  mkdirSync(join(stDir, 'data/default-user/extensions'), { recursive: true })
  writeFileSync(join(stDir, 'package.json'), '{}', 'utf8')
  writeFileSync(join(stDir, 'server.js'), '// st', 'utf8')
}

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'stlext'))
  gitRunnerCalls = []
})

afterEach(() => {
  rmSync(baseDir, { force: true, recursive: true })
})

describe('名称正则（← EXTENSION_NAME_RE，1:1）', () => {
  it('拒绝路径与 shell 元字符（← test_extension_name_rejects_path_and_shell_metacharacters）', () => {
    for (const name of ['../outside', 'nested/name', 'name & whoami', 'name"bad']) {
      expect(() => validateExtensionName(name)).toThrow()
    }
  })

  it('接受字母数字下划线短横线', () => {
    expect(validateExtensionName('  safe-Name_1  ')).toBe('safe-Name_1')
    expect(EXTENSION_NAME_RE.test('a-b_C9')).toBe(true)
  })
})

describe('realpath 遏制（← _safe_extension_path）', () => {
  it('合法名称落在受管目录内（← test_safe_extension_path_stays_under_managed_directory）', () => {
    const result = safeExtensionPath(baseDir, 'safe-name_1')
    expect(result).toBe(join(realpathBestEffort(baseDir), 'safe-name_1'))
  })

  it('目标不存在时同样可用（安装场景，词法消除 ..）', () => {
    const result = safeExtensionPath(baseDir, 'not-yet-created')
    expect(isPathUnder(realpathBestEffort(baseDir), result)).toBe(true)
    expect(existsSync(result)).toBe(false)
  })
})

describe('git 安装（← install_from_git）', () => {
  it('不安全的自定义名称在校验阶段被拒绝，不触达 git（← Python 安全用例）', async () => {
    setupInstalledSt()
    const runner = makeGitRunner(() => undefined)
    const manager = makeManager({ gitRunner: runner.run })
    const result = await manager.installFromGit(
      'https://github.com/example/repository.git',
      'global',
      '../outside',
    )
    expect(result.ok).toBe(false)
    expect(gitRunnerCalls.length).toBe(0)
  })

  it('参数列表执行 clone，绝不 shell 拼接（← test_git_install_uses_argument_list_without_shell）', async () => {
    setupInstalledSt()
    const manager = makeManager({
      gitRunner: async (args) => {
        gitRunnerCalls.push({ args, cwd: baseDir })
        // 模拟 clone 成功创建有效扩展
        const target = args[args.length - 1] as string
        mkdirSync(target, { recursive: true })
        writeFileSync(join(target, 'manifest.json'), '{"display_name":"Repo"}', 'utf8')
        return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      },
    })
    const result = await manager.installFromGit(
      'https://github.com/example/repository.git',
      'global',
      'safe-name',
    )
    expect(result.ok).toBe(true)
    expect(gitRunnerCalls.length).toBe(1)
    const args = gitRunnerCalls[0]?.args ?? []
    expect(args.slice(0, 4)).toEqual(['clone', '--depth', '1', '--'])
    expect(args[4]).toBe('https://github.com/example/repository.git')
    // 目标必须落在全局扩展目录内
    const target = args[5] ?? ''
    expect(isPathUnder(realpathBestEffort(manager.getGlobalExtPath()), target)).toBe(true)
    expect(basename(target)).toBe('safe-name')
  })

  it('clone 成功但缺少 manifest/index.js 时清理并报错', async () => {
    setupInstalledSt()
    const manager = makeManager({
      gitRunner: async (args) => {
        gitRunnerCalls.push({ args, cwd: baseDir })
        mkdirSync(args[args.length - 1] as string, { recursive: true })
        writeFileSync(join(args[args.length - 1] as string, 'readme.md'), 'x', 'utf8')
        return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      },
    })
    const result = await manager.installFromGit(
      'https://github.com/example/invalid.git',
      'global',
      'invalid-ext',
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('不是有效的 SillyTavern 扩展')
    expect(existsSync(join(manager.getGlobalExtPath(), 'invalid-ext'))).toBe(false)
  })

  it('URL 安全校验：拒绝 ssh 协议、带凭据、无主机名（← urlsplit 语义 1:1）', async () => {
    setupInstalledSt()
    const manager = makeManager()
    for (const bad of [
      'git@github.com:example/repo.git',
      'https://user:pass@example.com/repo.git',
      'ftp://example.com/repo',
      'file:///C:/repo',
      'not a url',
    ]) {
      const result = await manager.installFromGit(bad, 'global')
      expect(result.ok).toBe(false)
      expect(result.message).toContain('无效的仓库 URL')
    }
    expect(gitRunnerCalls.length).toBe(0)
  })

  it('clone 失败留下的半成品目录被清理（不阻塞下次安装）', async () => {
    setupInstalledSt()
    // 模拟 git 在目标目录留下半成品后失败（磁盘/中断类本地错误，非网络类不触发镜像重试）
    const runner = makeGitRunner((args) => {
      const target = args[args.length - 1] as string
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, 'index.js.partial'), 'partial', 'utf8')
      return { ok: false, exitCode: 128, stdout: '', stderr: 'fatal: bad object HEAD' }
    })
    const manager = makeManager({ gitRunner: runner.run })

    const first = await manager.installFromGit(
      'https://github.com/example/partial.git',
      'global',
      'partial-ext',
    )
    expect(first.ok).toBe(false)
    expect(first.message).toContain('Git 克隆失败')
    expect(existsSync(join(manager.getGlobalExtPath(), 'partial-ext'))).toBe(false)

    // 残留目录被清掉后重试能再次触达 git，而不是永远撞"扩展已存在"
    const second = await manager.installFromGit(
      'https://github.com/example/partial.git',
      'global',
      'partial-ext',
    )
    expect(second.ok).toBe(false)
    expect(second.message).not.toContain('扩展已存在')
    expect(gitRunnerCalls.length).toBe(2)
  })

  it('已存在同名扩展时拒绝', async () => {
    setupInstalledSt()
    const manager = makeManager()
    const existing = join(manager.getGlobalExtPath(), 'exists')
    mkdirSync(existing, { recursive: true })
    writeFileSync(join(existing, 'index.js'), '// x', 'utf8')
    const result = await manager.installFromGit(
      'https://github.com/example/exists.git',
      'global',
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('扩展已存在')
  })
})

describe('embedded 扩展安装（Phase 4 设计 §8.3：IsoGitOps 浅克隆分支）', () => {
  it('embedded → isoGitCloneDepth(url, target, 1)，URL 校验与目录遏制不变，不触 gitRunner', async () => {
    setupInstalledSt()
    const isoCalls: Array<{ url: string; dir: string; depth: number }> = []
    const manager = makeManager({
      getEnvMode: () => 'embedded',
      isoGitCloneDepth: async (url, dir, depth = 1) => {
        isoCalls.push({ url, dir, depth })
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'manifest.json'), '{"display_name":"Repo"}', 'utf8')
        return { ok: true, message: '克隆完成' }
      },
    })
    const result = await manager.installFromGit(
      'https://github.com/example/repository.git',
      'global',
      'safe-name',
    )
    expect(result.ok).toBe(true)
    expect(result.message).toBe('成功安装扩展: safe-name')
    expect(isoCalls).toHaveLength(1)
    expect(isoCalls[0]?.url).toBe('https://github.com/example/repository.git')
    expect(isoCalls[0]?.depth).toBe(1)
    expect(isoCalls[0]?.dir).toBe(join(manager.getGlobalExtPath(), 'safe-name'))
    // spawn git runner 全程不触（embedded 无 git.exe）
    expect(gitRunnerCalls.length).toBe(0)
  })

  it('embedded：克隆产物无效时同样清理并报错（与 spawn 路径语义一致）', async () => {
    setupInstalledSt()
    const manager = makeManager({
      getEnvMode: () => 'embedded',
      isoGitCloneDepth: async (_url, dir) => {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'readme.md'), 'x', 'utf8')
        return { ok: true, message: '克隆完成' }
      },
    })
    const result = await manager.installFromGit(
      'https://github.com/example/invalid.git',
      'global',
      'invalid-ext',
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('不是有效的 SillyTavern 扩展')
    expect(existsSync(join(manager.getGlobalExtPath(), 'invalid-ext'))).toBe(false)
  })

  it('embedded：克隆失败消息透传（Git 克隆失败前缀）', async () => {
    setupInstalledSt()
    const manager = makeManager({
      getEnvMode: () => 'embedded',
      isoGitCloneDepth: async () => ({ ok: false, message: '目标目录已存在: x' }),
    })
    const result = await manager.installFromGit(
      'https://github.com/example/fail.git',
      'global',
      'fail-ext',
    )
    expect(result.ok).toBe(false)
    expect(result.message).toBe('Git 克隆失败: 目标目录已存在: x')
  })

  it('镜像前缀对 embedded 同样生效（URL 进入浅克隆前已被 applyGithubMirror 改写）', async () => {
    setupInstalledSt()
    const urls: string[] = []
    const manager = makeManager({
      getEnvMode: () => 'embedded',
      getMirror: () => 'gh-proxy.org',
      isoGitCloneDepth: async (url, dir) => {
        urls.push(url)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'manifest.json'), '{}', 'utf8')
        return { ok: true, message: '克隆完成' }
      },
    })
    const result = await manager.installFromGit(
      'https://github.com/example/mirrored.git',
      'global',
      'mirrored-ext',
    )
    expect(result.ok).toBe(true)
    expect(urls[0]).toBe('https://gh-proxy.org/https://github.com/example/mirrored.git')
  })

  it('D3 焊死：portable/system 全程不触 isoGitCloneDepth（浅克隆分支仅 embedded）', async () => {
    setupInstalledSt()
    const isoCalls: number[] = []
    const manager = makeManager({
      getEnvMode: () => 'system',
      isoGitCloneDepth: async () => {
        isoCalls.push(1)
        return { ok: false, message: '不应触达' }
      },
      gitRunner: async (args, cwd) => {
        gitRunnerCalls.push({ args, cwd })
        const target = args[args.length - 1] as string
        mkdirSync(target, { recursive: true })
        writeFileSync(join(target, 'manifest.json'), '{}', 'utf8')
        return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      },
    })
    const result = await manager.installFromGit(
      'https://github.com/example/sys.git',
      'global',
      'sys-ext',
    )
    expect(result.ok).toBe(true)
    expect(isoCalls.length).toBe(0)
    expect(gitRunnerCalls.length).toBe(1)
  })
})

describe('镜像改写（← _apply_github_mirror）', () => {
  it('gh-proxy.org 前置 GitHub/raw URL', () => {
    const manager = makeManager({ getMirror: () => 'gh-proxy.org' })
    expect(manager.applyGithubMirror('https://github.com/a/b')).toBe(
      'https://gh-proxy.org/https://github.com/a/b',
    )
    expect(manager.applyGithubMirror('https://raw.githubusercontent.com/a/b/c')).toBe(
      'https://gh-proxy.org/https://raw.githubusercontent.com/a/b/c',
    )
  })

  it('gh.llkk.cc 前置；非 GitHub URL 与 github 镜像原样返回', () => {
    const llkk = makeManager({ getMirror: () => 'gh.llkk.cc' })
    expect(llkk.applyGithubMirror('http://github.com/a/b')).toBe(
      'https://gh.llkk.cc/http://github.com/a/b',
    )
    expect(llkk.applyGithubMirror('https://example.com/a')).toBe('https://example.com/a')

    const github = makeManager({ getMirror: () => 'github' })
    expect(github.applyGithubMirror('https://github.com/a/b')).toBe('https://github.com/a/b')
  })

  it('GitHub URL 必须出现在开头（re.match 语义）', () => {
    const manager = makeManager({ getMirror: () => 'gh-proxy.org' })
    expect(manager.applyGithubMirror('https://evil.com/?u=https://github.com/a/b')).toBe(
      'https://evil.com/?u=https://github.com/a/b',
    )
  })
})

describe('ZIP 安装（← install_from_zip）', () => {
  it('单层目录 zip：使用内层目录名安装', () => {
    setupInstalledSt()
    const manager = makeManager()
    const zipPath = join(baseDir, 'my-ext-main.zip')
    writeFileSync(
      zipPath,
      zipSync({
        'my-ext/manifest.json': Buffer.from('{"display_name":"My Ext","version":"1.0"}', 'utf8'),
        'my-ext/index.js': Buffer.from('// entry', 'utf8'),
      }),
    )
    const result = manager.installFromZip(zipPath, 'global')
    expect(result.ok).toBe(true)
    const installed = join(manager.getGlobalExtPath(), 'my-ext')
    expect(existsSync(join(installed, 'manifest.json'))).toBe(true)
    expect(existsSync(join(installed, 'index.js'))).toBe(true)
  })

  it('自定义名称安装', () => {
    setupInstalledSt()
    const manager = makeManager()
    const zipPath = join(baseDir, 'anything.zip')
    writeFileSync(
      zipPath,
      zipSync({ 'index.js': Buffer.from('// entry', 'utf8') }),
    )
    const result = manager.installFromZip(zipPath, 'user', 'custom-name')
    expect(result.ok).toBe(true)
    expect(existsSync(join(manager.getUserExtPath(), 'custom-name', 'index.js'))).toBe(true)
  })

  it('Zip-Slip：越界 entry 被拒绝，不落盘（遏制检查）', () => {
    setupInstalledSt()
    const manager = makeManager()
    const zipPath = join(baseDir, 'evil.zip')
    writeFileSync(
      zipPath,
      zipSync({
        'evil-ext/index.js': Buffer.from('// x', 'utf8'),
        '../escaped.txt': Buffer.from('evil', 'utf8'),
      }),
    )
    const result = manager.installFromZip(zipPath, 'global')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('ZIP 包含不安全的路径')
    expect(existsSync(join(manager.getGlobalExtPath(), 'escaped.txt'))).toBe(false)
    expect(existsSync(join(baseDir, 'escaped.txt'))).toBe(false)
  })

  it('非 ZIP 文件与不存在文件被拒绝', () => {
    setupInstalledSt()
    const manager = makeManager()
    const notZip = join(baseDir, 'not.zip')
    writeFileSync(notZip, Buffer.from('plain text, definitely not zip'))
    expect(manager.installFromZip(notZip, 'global').message).toContain('无效的文件格式')
    expect(manager.installFromZip(join(baseDir, 'missing.zip'), 'global').message).toContain(
      'ZIP 文件不存在',
    )
  })

  it('文件名提取：去扩展名 + 去 main/master/latest 后缀', () => {
    const manager = makeManager()
    expect(manager.extractNameFromZipFilename('my-ext-main.zip')).toBe('my-ext')
    expect(manager.extractNameFromZipFilename('My_Ext_master.ZIP')).toBe('My_Ext')
    expect(manager.extractNameFromZipFilename('plain.zip')).toBe('plain')
    expect(manager.extractNameFromZipFilename('ext-latest-1.2.zip')).toBe('ext-latest-1.2')
  })
})

describe('扫描与目录操作（← scan_extensions / move / rename / duplicate / delete）', () => {
  it('扫描：有效/无效/隐藏目录、manifest 加载、排序', () => {
    setupInstalledSt()
    const manager = makeManager()
    const globalDir = manager.getGlobalExtPath()
    mkdirSync(join(globalDir, 'Beta'), { recursive: true })
    writeFileSync(join(globalDir, 'Beta/manifest.json'), '{"display_name":"B","version":"2","author":"me"}', 'utf8')
    mkdirSync(join(globalDir, 'alpha'), { recursive: true })
    writeFileSync(join(globalDir, 'alpha/index.js'), '// x', 'utf8')
    mkdirSync(join(globalDir, 'broken'), { recursive: true })
    mkdirSync(join(globalDir, '.hidden'), { recursive: true })
    writeFileSync(join(globalDir, '.hidden/index.js'), '// x', 'utf8')

    const extensions = manager.scanExtensions('global')
    expect(extensions.map((e) => e.name)).toEqual(['alpha', 'Beta', 'broken'])
    expect(extensions[0]?.isValid).toBe(true)
    expect(extensions[0]?.manifest).toBeNull()
    const beta = extensions[1]
    expect(beta?.isValid).toBe(true)
    expect(beta?.manifest?.display_name).toBe('B')
    expect(extensions[2]?.isValid).toBe(false)
    expect(extensions[2]?.errorMsg).toContain('缺少 manifest.json 或 index.js')
  })

  it('getAllExtensions 返回两类', () => {
    setupInstalledSt()
    const manager = makeManager()
    const all = manager.getAllExtensions()
    expect(all.global).toEqual([])
    expect(all.user).toEqual([])
  })

  it('SillyTavern 未安装时扫描返回空列表', () => {
    const manager = makeManager()
    expect(manager.scanExtensions('global')).toEqual([])
  })

  it('移动：全局 → 用户', () => {
    setupInstalledSt()
    const manager = makeManager()
    mkdirSync(join(manager.getGlobalExtPath(), 'mover'), { recursive: true })
    writeFileSync(join(manager.getGlobalExtPath(), 'mover/index.js'), '// x', 'utf8')
    const [ext] = manager.scanExtensions('global')
    const result = manager.moveExtension(ext as never, 'user')
    expect(result.ok).toBe(true)
    expect(existsSync(join(manager.getUserExtPath(), 'mover/index.js'))).toBe(true)
    expect(existsSync(join(manager.getGlobalExtPath(), 'mover'))).toBe(false)
  })

  it('改名与复制（含遏制校验）', () => {
    setupInstalledSt()
    const manager = makeManager()
    mkdirSync(join(manager.getUserExtPath(), 'orig'), { recursive: true })
    writeFileSync(join(manager.getUserExtPath(), 'orig/index.js'), '// x', 'utf8')
    const [ext] = manager.scanExtensions('user')

    expect(manager.renameExtension(ext as never, '../escape').ok).toBe(false)
    expect(manager.renameExtension(ext as never, 'orig').ok).toBe(false)
    expect(manager.renameExtension(ext as never, 'renamed').ok).toBe(true)
    expect(existsSync(join(manager.getUserExtPath(), 'renamed/index.js'))).toBe(true)

    const [renamed] = manager.scanExtensions('user')
    expect(manager.duplicateExtension(renamed as never, 'global').ok).toBe(true)
    expect(existsSync(join(manager.getGlobalExtPath(), 'renamed/index.js'))).toBe(true)
    expect(existsSync(join(manager.getUserExtPath(), 'renamed/index.js'))).toBe(true)
  })

  it('删除：路径不在声明的受管目录中时拒绝', () => {
    setupInstalledSt()
    const manager = makeManager()
    const result = manager.deleteExtension({
      name: 'evil',
      path: join(baseDir, 'elsewhere'),
      extType: 'global',
      manifest: null,
      isValid: true,
      errorMsg: '',
    })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('删除扩展失败')
  })

  it('删除：正常删除受管扩展', () => {
    setupInstalledSt()
    const manager = makeManager()
    mkdirSync(join(manager.getUserExtPath(), 'gone'), { recursive: true })
    writeFileSync(join(manager.getUserExtPath(), 'gone/index.js'), '// x', 'utf8')
    const [ext] = manager.scanExtensions('user')
    expect(manager.deleteExtension(ext as never).ok).toBe(true)
    expect(existsSync(join(manager.getUserExtPath(), 'gone'))).toBe(false)
  })
})

describe('isZipFile 魔数检查（← zipfile.is_zipfile 等价）', () => {
  it('接受 fflate 生成的 zip，拒绝普通文件', () => {
    const manager = makeManager()
    const good = join(baseDir, 'good.zip')
    writeFileSync(good, zipSync({ 'a.txt': Buffer.from('x', 'utf8') }))
    expect(manager.isZipFile(good)).toBe(true)
    const bad = join(baseDir, 'bad.zip')
    writeFileSync(bad, Buffer.from('nope'))
    expect(manager.isZipFile(bad)).toBe(false)
  })
})

describe('真实 fflate 往返（与 sync server 共用管线）', () => {
  it('zipSync → unzipSync 内容一致', () => {
    const zipped = zipSync({ 'dir/file.txt': Buffer.from('hello 中文', 'utf8') })
    const unzipped = unzipSync(zipped)
    expect(Buffer.from(unzipped['dir/file.txt'] as Uint8Array).toString('utf8')).toBe('hello 中文')
  })
})

// ---------------------------------------------------------------------------
// 服务端插件（SillyTavern/plugins）：扫描/删除/总开关
// ---------------------------------------------------------------------------

function setupServerPlugin(
  name: string,
  options: { git: boolean; index: boolean; manifest: Record<string, unknown> | null },
): string {
  const pluginDir = join(baseDir, 'SillyTavern', 'plugins', name)
  mkdirSync(pluginDir, { recursive: true })
  if (options.index) writeFileSync(join(pluginDir, 'index.js'), '// plugin', 'utf8')
  if (options.manifest !== null) {
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify(options.manifest), 'utf8')
  }
  if (options.git) mkdirSync(join(pluginDir, '.git'), { recursive: true })
  return pluginDir
}

describe('服务端插件（plugins/）扫描与删除', () => {
  it('名称校验：拒绝路径/..，接受点号目录名', () => {
    expect(validateServerPluginName('plugin-1')).toBe('plugin-1')
    expect(validateServerPluginName('my.plugin')).toBe('my.plugin')
    for (const bad of ['../outside', 'a/b', '..', '', 'a\\b']) {
      expect(() => validateServerPluginName(bad)).toThrow()
    }
  })

  it('扫描目录包/单文件/无效目录，跳过保留文件与 node_modules', () => {
    setupInstalledSt()
    setupServerPlugin('pkg-plugin', {
      git: true,
      index: true,
      manifest: {
        name: 'pkg-plugin',
        version: '2.0.0',
        author: { name: 'Alice' },
        main: 'index.js',
      },
    })
    setupServerPlugin('index-only', { git: false, index: true, manifest: null })
    setupServerPlugin('broken', { git: false, index: false, manifest: null })
    const pluginsDir = join(baseDir, 'SillyTavern', 'plugins')
    writeFileSync(join(pluginsDir, 'single.js'), '// single', 'utf8')
    writeFileSync(join(pluginsDir, 'readme.md'), 'not a plugin', 'utf8')
    writeFileSync(join(pluginsDir, '.gitkeep'), '', 'utf8')
    writeFileSync(join(pluginsDir, 'package.json'), '{"name":"sillytavern-plugins"}', 'utf8')
    mkdirSync(join(pluginsDir, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(pluginsDir, 'node_modules', 'dep', 'package.json'), '{}', 'utf8')

    const manager = makeManager()
    const plugins = manager.scanServerPlugins()
    expect(plugins.map((plugin) => plugin.name)).toEqual([
      'broken',
      'index-only',
      'pkg-plugin',
      'single.js',
    ])

    const pkg = plugins.find((plugin) => plugin.name === 'pkg-plugin')
    expect(pkg?.isValid).toBe(true)
    expect(pkg?.isGitRepo).toBe(true)
    expect(pkg?.entryType).toBe('directory')
    expect(extensionDisplayFields(pkg as never)).toMatchObject({
      displayName: 'pkg-plugin',
      version: '2.0.0',
      author: 'Alice',
    })
    expect(plugins.find((plugin) => plugin.name === 'broken')?.isValid).toBe(false)
    expect(plugins.find((plugin) => plugin.name === 'single.js')?.entryType).toBe('file')
  })

  it('删除目录插件；保留文件与越界名称拒绝', () => {
    setupInstalledSt()
    const pluginDir = setupServerPlugin('pkg-plugin', {
      git: false,
      index: true,
      manifest: null,
    })
    const manager = makeManager()
    const [plugin] = manager.scanServerPlugins()
    expect(manager.deleteServerPlugin(plugin as never).ok).toBe(true)
    expect(existsSync(pluginDir)).toBe(false)

    writeFileSync(join(baseDir, 'SillyTavern', 'plugins', 'package.json'), '{}', 'utf8')
    const reserved = manager.deleteServerPlugin({
      name: 'package.json',
      path: join(baseDir, 'SillyTavern', 'plugins', 'package.json'),
      entryType: 'file',
      manifest: null,
      isValid: true,
      errorMsg: '',
      isGitRepo: false,
    })
    expect(reserved.ok).toBe(false)
    expect(reserved.message).toContain('内置文件不可删除')

    const traversal = manager.deleteServerPlugin({
      name: '../outside',
      path: join(baseDir, 'outside'),
      entryType: 'directory',
      manifest: null,
      isValid: true,
      errorMsg: '',
      isGitRepo: false,
    })
    expect(traversal.ok).toBe(false)
  })

  it('enableServerPlugins 读写 config.yaml（重启生效）', () => {
    setupInstalledSt()
    writeFileSync(
      join(baseDir, 'SillyTavern', 'config.yaml'),
      'listen: false\nenableServerPlugins: false\n',
      'utf8',
    )
    const manager = makeManager()
    expect(manager.serverPluginsEnabled()).toBe(false)
    const result = manager.setServerPluginsEnabled(true)
    expect(result.ok).toBe(true)
    expect(result.message).toContain('启用')
    expect(readFileSync(join(baseDir, 'SillyTavern', 'config.yaml'), 'utf8')).toContain(
      'enableServerPlugins: true',
    )
    expect(manager.serverPluginsEnabled()).toBe(true)
  })
})

describe('服务端插件安装（Git/ZIP 落点 plugins）', () => {
  it('Git 安装：落点 plugins，克隆产物按服务端插件校验', async () => {
    setupInstalledSt()
    const runner = makeGitRunner((args) => {
      const target = args[args.length - 1] as string
      mkdirSync(target, { recursive: true })
      writeFileSync(
        join(target, 'package.json'),
        JSON.stringify({ name: 'srv-plugin', main: 'index.js' }),
        'utf8',
      )
      writeFileSync(join(target, 'index.js'), '// srv', 'utf8')
    })
    const manager = makeManager({
      getEnvMode: () => 'portable',
      gitRunner: runner.run,
    })
    const result = await manager.installServerPluginFromGit(
      'https://github.com/example/srv-plugin.git',
    )
    expect(result.ok).toBe(true)
    expect(result.message).toContain('服务端插件')
    const target = join(manager.getServerPluginPath(), 'srv-plugin')
    expect(existsSync(join(target, 'index.js'))).toBe(true)
    expect(manager.scanServerPlugins().some((plugin) => plugin.name === 'srv-plugin')).toBe(true)
  })

  it('Git 安装：仅 manifest.json 的客户端扩展被服务端校验拒绝并清理', async () => {
    setupInstalledSt()
    const runner = makeGitRunner((args) => {
      const target = args[args.length - 1] as string
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, 'manifest.json'), '{}', 'utf8')
    })
    const manager = makeManager({
      getEnvMode: () => 'portable',
      gitRunner: runner.run,
    })
    const result = await manager.installServerPluginFromGit(
      'https://github.com/example/client-only.git',
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('服务端插件')
    expect(existsSync(join(manager.getServerPluginPath(), 'client-only'))).toBe(false)
  })

  it('ZIP 安装：单顶目录包落点 plugins，scan 可见', () => {
    setupInstalledSt()
    const zipPath = join(baseDir, 'srv-plugin.zip')
    writeFileSync(
      zipPath,
      zipSync({
        'srv-plugin/package.json': Buffer.from(
          JSON.stringify({ name: 'srv-plugin', main: 'index.js' }),
          'utf8',
        ),
        'srv-plugin/index.js': Buffer.from('// srv', 'utf8'),
      }),
    )
    const manager = makeManager()
    const result = manager.installServerPluginFromZip(zipPath)
    expect(result.ok).toBe(true)
    expect(result.message).toContain('服务端插件')
    expect(existsSync(join(manager.getServerPluginPath(), 'srv-plugin', 'index.js'))).toBe(true)
    expect(manager.scanServerPlugins().some((plugin) => plugin.name === 'srv-plugin')).toBe(true)
  })

  it('服务端插件允许点号名称（客户端扩展名称规则不放宽）', async () => {
    setupInstalledSt()
    const runner = makeGitRunner((args) => {
      const target = args[args.length - 1] as string
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, 'index.js'), '// srv', 'utf8')
    })
    const manager = makeManager({
      getEnvMode: () => 'portable',
      gitRunner: runner.run,
    })
    const result = await manager.installServerPluginFromGit(
      'https://github.com/example/srv.git',
      'my.plugin',
    )
    expect(result.ok).toBe(true)
    expect(existsSync(join(manager.getServerPluginPath(), 'my.plugin', 'index.js'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 更新检查 / 手动更新（spawn 状态机 + embedded 路由）
// ---------------------------------------------------------------------------

function makeUpdateRunner(script: (args: string[]) => GitRunnerResult | void) {
  return makeGitRunner(script).run
}

describe('扩展/服务端插件更新检查', () => {
  it('非 Git 安装 → not-git，不触达 git', async () => {
    setupInstalledSt()
    const pluginDir = setupServerPlugin('plain-plugin', {
      git: false,
      index: true,
      manifest: null,
    })
    const manager = makeManager({
      gitRunner: makeUpdateRunner(() => undefined),
      getEnvMode: () => 'portable',
    })
    const result = await manager.checkUpdate(pluginDir)
    expect(result.state).toBe('not-git')
    expect(gitRunnerCalls.length).toBe(0)
  })

  it('fetch 后远端领先 → update-available（含短哈希）', async () => {
    setupInstalledSt()
    const pluginDir = setupServerPlugin('git-plugin', {
      git: true,
      index: true,
      manifest: null,
    })
    const manager = makeManager({
      getEnvMode: () => 'portable',
      gitRunner: makeUpdateRunner((args) => {
        const command = args.join(' ')
        if (command === 'remote get-url origin') {
          return { ok: true, exitCode: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' }
        }
        if (command === 'rev-parse --abbrev-ref --symbolic-full-name @{u}') {
          return { ok: true, exitCode: 0, stdout: 'origin/main\n', stderr: '' }
        }
        if (command === 'rev-parse --verify HEAD') {
          return { ok: true, exitCode: 0, stdout: 'aaaaaaa1111\n', stderr: '' }
        }
        if (command === 'rev-parse --verify origin/main') {
          return { ok: true, exitCode: 0, stdout: 'bbbbbbb2222\n', stderr: '' }
        }
        if (command === 'merge-base --is-ancestor HEAD origin/main') {
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        return undefined
      }),
    })
    const result = await manager.checkUpdate(pluginDir)
    expect(result.state).toBe('update-available')
    expect(result.currentCommit).toBe('aaaaaaa1111')
    expect(result.remoteCommit).toBe('bbbbbbb2222')
    expect(result.message).toContain('bbbbbbb')
    expect(gitRunnerCalls.some((call) => call.args[0] === 'fetch')).toBe(true)
  })

  it('HEAD 相同 → up-to-date；本地领先 → local-ahead；分叉 → diverged', async () => {
    setupInstalledSt()
    const pluginDir = setupServerPlugin('git-plugin', { git: true, index: true, manifest: null })
    const run = async (
      head: string,
      remote: string,
      behind: boolean,
      ahead: boolean,
    ): Promise<string> => {
      const manager = makeManager({
        getEnvMode: () => 'portable',
        gitRunner: makeUpdateRunner((args) => {
          const command = args.join(' ')
          if (command === 'remote get-url origin') {
            return { ok: true, exitCode: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' }
          }
          if (command === 'rev-parse --abbrev-ref --symbolic-full-name @{u}') {
            return { ok: true, exitCode: 0, stdout: 'origin/main\n', stderr: '' }
          }
          if (command === 'rev-parse --verify HEAD') {
            return { ok: true, exitCode: 0, stdout: `${head}\n`, stderr: '' }
          }
          if (command === 'rev-parse --verify origin/main') {
            return { ok: true, exitCode: 0, stdout: `${remote}\n`, stderr: '' }
          }
          if (command === 'merge-base --is-ancestor HEAD origin/main') {
            return { ok: behind, exitCode: behind ? 0 : 1, stdout: '', stderr: '' }
          }
          if (command === 'merge-base --is-ancestor origin/main HEAD') {
            return { ok: ahead, exitCode: ahead ? 0 : 1, stdout: '', stderr: '' }
          }
          return undefined
        }),
      })
      return (await manager.checkUpdate(pluginDir)).state
    }
    expect(await run('same', 'same', false, false)).toBe('up-to-date')
    expect(await run('newer', 'older', false, true)).toBe('local-ahead')
    expect(await run('left', 'right', false, false)).toBe('diverged')
  })

  it('受管目录外的路径拒绝检查', async () => {
    setupInstalledSt()
    const manager = makeManager({ getEnvMode: () => 'portable' })
    const result = await manager.checkUpdate(join(baseDir, 'elsewhere'))
    expect(result.state).toBe('failed')
    expect(result.message).toContain('不在受管扩展目录内')
  })

  it('脏工作区拒绝更新，不执行 fetch/merge', async () => {
    setupInstalledSt()
    const pluginDir = setupServerPlugin('git-plugin', { git: true, index: true, manifest: null })
    const manager = makeManager({
      getEnvMode: () => 'portable',
      gitRunner: makeUpdateRunner((args) => {
        if (args.join(' ') === 'status --porcelain --untracked-files=no') {
          return { ok: true, exitCode: 0, stdout: ' M index.js\n', stderr: '' }
        }
        return undefined
      }),
    })
    const result = await manager.updateManagedItem(pluginDir)
    expect(result.ok).toBe(false)
    expect(result.message).toContain('本地修改')
    expect(gitRunnerCalls.some((call) => call.args[0] === 'fetch')).toBe(false)
  })

  it('干净工作区 → fetch + merge --ff-only，回报新旧短哈希', async () => {
    setupInstalledSt()
    const pluginDir = setupServerPlugin('git-plugin', { git: true, index: true, manifest: null })
    let headReads = 0
    const manager = makeManager({
      getEnvMode: () => 'portable',
      gitRunner: makeUpdateRunner((args) => {
        const command = args.join(' ')
        if (command === 'status --porcelain --untracked-files=no') {
          return { ok: true, exitCode: 0, stdout: '', stderr: '' }
        }
        if (command === 'remote get-url origin') {
          return { ok: true, exitCode: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' }
        }
        if (command === 'rev-parse --abbrev-ref --symbolic-full-name @{u}') {
          return { ok: true, exitCode: 0, stdout: 'origin/main\n', stderr: '' }
        }
        if (command === 'rev-parse --verify HEAD') {
          headReads += 1
          return {
            ok: true,
            exitCode: 0,
            stdout: headReads === 1 ? 'oldoldold111\n' : 'newnewnew222\n',
            stderr: '',
          }
        }
        return undefined
      }),
    })
    const result = await manager.updateManagedItem(pluginDir)
    expect(result.ok).toBe(true)
    expect(result.message).toContain('oldoldo')
    expect(result.message).toContain('newnewn')
    expect(
      gitRunnerCalls.some((call) => call.args.join(' ') === 'merge --ff-only origin/main'),
    ).toBe(true)
  })

  it('embedded 模式路由到 isoGit 实现', async () => {
    setupInstalledSt()
    const pluginDir = setupServerPlugin('git-plugin', { git: true, index: true, manifest: null })
    const calls: string[] = []
    const manager = makeManager({
      getEnvMode: () => 'embedded',
      isoRepoUpdate: {
        checkRepoUpdate: async (dir) => {
          calls.push(`check:${dir}`)
          return {
            state: 'update-available',
            message: '发现新版本',
            currentCommit: 'a',
            remoteCommit: 'b',
          }
        },
        pullRepoUpdate: async (dir) => {
          calls.push(`pull:${dir}`)
          return { ok: true, message: '更新成功' }
        },
      },
    })
    expect((await manager.checkUpdate(pluginDir)).state).toBe('update-available')
    expect((await manager.updateManagedItem(pluginDir)).ok).toBe(true)
    expect(calls).toEqual([`check:${pluginDir}`, `pull:${pluginDir}`])
    expect(gitRunnerCalls.length).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// 单例 getExtensionManager：晚到的 log 选项生效（Bug#7：first-wins 吞日志）
// ---------------------------------------------------------------------------

describe('getExtensionManager 单例（晚到 log 选项）', () => {
  afterEach(() => {
    __resetExtensionManagerForTests()
  })

  it('先以无 log 创建，再传 log → 后续操作日志进新回调', () => {
    setupInstalledSt()
    // 首次创建（无 log，模拟视图先到）；随后对话框传入 log
    const first = getExtensionManager({ baseDir })
    const messages: string[] = []
    const second = getExtensionManager({ baseDir, log: (message) => messages.push(message) })
    expect(second).toBe(first)

    mkdirSync(join(second.getUserExtPath(), 'late-log'), { recursive: true })
    writeFileSync(join(second.getUserExtPath(), 'late-log/index.js'), '// x', 'utf8')
    const [ext] = second.scanExtensions('user')
    expect(second.deleteExtension(ext as never).ok).toBe(true)
    expect(messages.some((message) => message.includes('已删除扩展: late-log'))).toBe(true)
  })
})
