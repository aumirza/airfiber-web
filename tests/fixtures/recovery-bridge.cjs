const readline = require('node:readline')

const mode = process.argv[2]
let code = 0
let state = 'idle'
let respond = true
let direction = ''
let remote = ''
let clearCount = 0

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}
function status() {
  send({
    type: 'status',
    registered: code === 200,
    registrationCode: code,
    registrationStatus: `SIP ${code}`,
    call: { state, remote, direction, reason: '', statusCode: 0 },
  })
}

process.on('SIGUSR1', () => {
  if (mode === 'temporary') {
    code = 503
    status()
    setTimeout(() => {
      code = 200
      status()
    }, 220)
  } else if (mode === 'during-call') {
    state = 'active'
    direction = 'incoming'
    remote = '<sip:09876543210@ims.example>'
    code = 403
    status()
  } else if (mode === 'incoming') {
    state = 'ringing'
    direction = 'incoming'
    remote = '<sip:09876543210@ims.example>'
    status()
  } else if (mode === 'unresponsive') {
    respond = false
    process.stdin.pause()
  } else if (mode === 'crash') {
    process.exit(1)
  }
})

process.on('SIGUSR2', () => {
  if (state === 'active') {
    send({ type: 'dtmf', digit: '5' })
  }
})

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.type === 'init') {
    code = mode === 'rejected' && msg.account.password === 'old-fixture' ? 403 : mode === 'no-registration' ? 0 : 200
    status()
  } else if (msg.type === 'status' && respond) {
    status()
  } else if (msg.type === 'mic') {
    if (state === 'active' && typeof msg.pcm === 'string') {
      // Echo back received 16 kHz PCM frame so integration tests can verify bidirectional media
      send({ type: 'audio', pcm: msg.pcm })
    }
  } else if (msg.type === 'clear_audio') {
    clearCount++
  } else if (['dial', 'answer', 'hangup', 'dtmf'].includes(msg.type)) {
    if (msg.type === 'dial') {
      direction = 'outgoing'
      remote = msg.number || ''
      state = 'active'
      status()
      send({ type: 'action', id: msg.id })
    } else if (msg.type === 'answer') {
      state = 'active'
      status()
      send({ type: 'action', id: msg.id })
    } else if (msg.type === 'hangup') {
      direction = ''
      remote = ''
      state = 'idle'
      status()
      send({ type: 'action', id: msg.id })
    } else if (msg.type === 'dtmf') {
      send({ type: 'action', id: msg.id })
      if (state === 'active') send({ type: 'dtmf', digit: String(msg.digits)[0] })
    }
  }
})
