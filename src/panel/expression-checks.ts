export type ExpressionCheck = { role: 'copy-repeat' | 'source' | 'source-repeat'; path: string }
type Require = (name: string) => any

// A reference hash covers every decoded channel, including RGB under alpha zero.
// Read one file at a time so a conditional check never retains four decoded frames.
async function rgbaDigest(file: string, width: number, height: number, maxBytes: number, req: Require, extension: string) {
  const fs = req('fs').promises
  const size = (await fs.stat(file)).size
  if (size > maxBytes) throw Error('表达式对照 PNG 超出本轮图像缓存预算。')
  const bytes = await fs.readFile(file)
  if (bytes.length !== size || bytes.length < 45 || bytes.readUInt32BE(0) !== 0x89504e47 ||
      bytes.readUInt32BE(4) !== 0x0d0a1a0a || bytes.readUInt32BE(12) !== 0x49484452 ||
      bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height || bytes[24] !== 8 || bytes[25] !== 6) {
    throw Error('表达式对照帧尺寸或 RGBA 格式错误。')
  }
  const { PNG } = req(extension + '/node_modules/pngjs/lib/png.js')
  const data = await new Promise<Uint8Array>((resolve,reject) => {
    new PNG({checkCRC:true}).parse(bytes, (error: Error | null, image: {data: Uint8Array}) => {
      if (error) reject(error)
      else resolve(image.data)
    })
  })
  if (data.length !== width * height * 4) throw Error('表达式对照帧解码不完整。')
  return req('crypto').createHash('sha256').update(data).digest('hex') as string
}

export async function verifyExpressionFrames(row: {path:string; layerId:number|null; expressionChecks?:ExpressionCheck[]; expressionMismatch?:string},
    width: number, height: number, maxBytes: number, req: Require, extension: string, checkCancel: () => void) {
  const roles = row.layerId === null ? ['copy-repeat','source','source-repeat'] : ['copy-repeat']
  const checks = row.expressionChecks
  if (!checks || checks.length !== roles.length || checks.some((c,i) => c.role !== roles[i])) {
    throw Error('结果不确定：缺少动态表达式的完整对照帧。')
  }
  const paths = [row.path,...checks.map(c => c.path)]
  const path = req('path')
  if (new Set(paths).size !== paths.length || paths.some(f => path.dirname(f) !== path.dirname(row.path) ||
      !/^__PIXELTRACE_TMP__frame\d+_-?\d+\.png$/i.test(path.basename(f)))) {
    throw Error('结果不确定：动态表达式的对照帧路径无效或重复。')
  }
  const hashes: string[] = []
  for (const file of paths) {
    checkCancel()
    hashes.push(await rgbaDigest(file,width,height,maxBytes,req,extension))
  }
  checkCancel()
  if (hashes.length === 4 && hashes[2] !== hashes[3]) throw Error('结果不确定：原合成在同一时间的两次渲染像素不同。')
  if (hashes[0] !== hashes[1]) throw Error('结果不确定：' +
    (row.layerId === null ? '副本基准' : '图层消融') + '在同一时间的两次渲染像素不同。')
  if (hashes.length === 4 && hashes[0] !== hashes[2]) throw Error('结果不确定：原合成与副本在同一时间的基准像素不同。')
  if (row.expressionMismatch) throw Error('结果不确定：消融时原合成与副本的动态属性求值无法确认一致，' + row.expressionMismatch)
}
