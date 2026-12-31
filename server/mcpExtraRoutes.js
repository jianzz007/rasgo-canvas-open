'use strict'
const credits = require('./credits')
const { precheckGeneration } = require('./mcpPrecheck')
const characterWorkshop = require('./characterWorkshop')

function mount(app, { fsStore }) {
  // #4 无副作用生成前预检
  app.post('/api/mcp/precheck', (req, res) => {
    if (!credits.allows(req.auth && req.auth.user, 'mcpAccess')) {
      return res.status(403).json({ error: { message: '当前账号无 MCP 接入权限' } })
    }
    try {
      const result = precheckGeneration(req.body || {}, req.auth && req.auth.user)
      res.json(result)
    } catch (e) {
      res.status(400).json({ error: { message: String((e && e.message) || e) } })
    }
  })

  // #10 角色替换工坊：短片段变速对齐准备 / 生成后快放恢复原时长与音轨
  app.post('/api/canvas/character-workshop/prepare-clip', (req, res) => {
    if (!credits.allows(req.auth && req.auth.user, 'shortFilm')) {
      return res.status(403).json({ error: { message: '当前账号无成片合成与剪辑导出权限' } })
    }
    void characterWorkshop.handlePrepareClip(req, res, { fsStore })
  })

  app.post('/api/canvas/character-workshop/restore-clip', (req, res) => {
    if (!credits.allows(req.auth && req.auth.user, 'shortFilm')) {
      return res.status(403).json({ error: { message: '当前账号无成片合成与剪辑导出权限' } })
    }
    void characterWorkshop.handleRestoreClip(req, res, { fsStore })
  })
}

module.exports = { mount }
