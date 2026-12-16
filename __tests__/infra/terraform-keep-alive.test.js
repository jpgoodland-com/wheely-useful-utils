const { readTfFile, getResourceBlock } = require('./helpers/tfHelper')

// The container's Node keep-alive must outlive the ALB idle
// timeout, or the ALB can hand a connection to the app just as Node
// closes it (502).
describe('Keep-alive timeout (ecs.tf, alb.tf)', () => {
  let keepAliveMs
  let albIdleTimeoutMs

  beforeAll(() => {
    const taskDefinition = getResourceBlock(
      readTfFile('ecs.tf'),
      'aws_ecs_task_definition',
      'app',
    )
    const m = taskDefinition.match(
      /name\s*=\s*"KEEP_ALIVE_TIMEOUT"\s*,\s*value\s*=\s*"(\d+)"/,
    )
    keepAliveMs = m ? Number(m[1]) : null

    // The ALB idle timeout is 60s (the AWS default) unless alb.tf
    // sets idle_timeout explicitly.
    const alb = getResourceBlock(readTfFile('alb.tf'), 'aws_lb', 'app')
    const t = alb.match(/^\s*idle_timeout\s*=\s*(\d+)/m)
    albIdleTimeoutMs = (t ? Number(t[1]) : 60) * 1000
  })

  it('sets KEEP_ALIVE_TIMEOUT on the container', () => {
    expect(keepAliveMs).not.toBeNull()
  })

  it('keeps the Node keep-alive above the ALB idle timeout', () => {
    expect(keepAliveMs).toBeGreaterThan(albIdleTimeoutMs)
  })
})
