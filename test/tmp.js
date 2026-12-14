// 测试专用临时目录：进程退出时统一删除，避免 %TEMP% 里堆积成百上千个 todo-* 目录。
// 用同步 API 放在 exit 钩子里（node --test 每个测试文件一个子进程，正常结束必触发）。
import { mkdtemp } from 'node:fs/promises'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const created = new Set()

process.on('exit', () => {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响测试结论（例如句柄未释放）；留给系统临时目录清理。
    }
  }
})

/** 创建本测试文件专属的临时目录（前缀沿用各文件原来的 todo-xxx-），进程退出时自动删除。 */
export async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  created.add(dir)
  return dir
}
