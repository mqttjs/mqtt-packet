import { DynamicBuffer } from '@platformatic/dynamic-buffer'
import { Buffer } from 'buffer'
import { EventEmitter } from 'events'
import Packet from './packet.js'
import constants from './constants.js'
import debugFactory from 'debug'

const debug = debugFactory('mqtt-packet:parser')
// Fatal UTF-8 decoder preserving leading U+FEFF [MQTT-1.5.3-1, MQTT-1.5.3-3].
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function isNonNullAscii (buf) {
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]
    if (b === 0 || b >= 0x80) return false
  }
  return true
}

class Parser extends EventEmitter {
  constructor () {
    super()
    this.parser = this.constructor.parser
  }

  static parser (opt) {
    if (!(this instanceof Parser)) return (new Parser()).parser(opt)

    this.settings = opt || {}

    this._states = [
      '_parseHeader',
      '_parseLength',
      '_parsePayload',
      '_newPacket'
    ]

    this._resetState()
    return this
  }

  _resetState () {
    debug('_resetState: resetting packet, error, _list, and _stateCounter')
    this.packet = new Packet()
    this.error = null
    this._list = new DynamicBuffer()
    // A mid-packet error leaves _pos non-zero; the next packet must not start there.
    this._pos = 0
    this._truncated = false
    this._limit = -1
    this._stateCounter = 0
  }

  parse (buf) {
    if (this.error) this._resetState()

    // dynamic-buffer needs Buffers; wrap views (Uint8Array, DataView) without copying, as bl did.
    if (!Buffer.isBuffer(buf)) {
      buf = ArrayBuffer.isView(buf)
        ? Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
        : Buffer.from(buf)
    }

    this._list.append(buf)
    debug('parse: current state: %s', this._states[this._stateCounter])
    while ((this.packet.length !== -1 || this._list.length > 0) &&
      this[this._states[this._stateCounter]]() &&
      !this.error) {
      this._stateCounter++
      debug('parse: state complete. _stateCounter is now: %d', this._stateCounter)
      debug('parse: packet.length: %d, buffer list length: %d', this.packet.length, this._list.length)
      if (this._stateCounter >= this._states.length) this._stateCounter = 0
    }
    debug('parse: exited while loop. packet: %d, buffer list length: %d', this.packet.length, this._list.length)
    return this._list.length
  }

  _parseHeader () {
    // There is at least one byte in the buffer
    const zero = this._list.readUInt8(0)
    const cmdIndex = zero >> constants.CMD_SHIFT
    this.packet.cmd = constants.types[cmdIndex]
    const headerFlags = zero & 0xf
    const requiredHeaderFlags = constants.requiredHeaderFlags[cmdIndex]
    if (requiredHeaderFlags != null && headerFlags !== requiredHeaderFlags) {
      // Where a flag bit is marked as “Reserved” in Table 2.2 - Flag Bits, it is reserved for future use and MUST be set to the value listed in that table [MQTT-2.2.2-1]. If invalid flags are received, the receiver MUST close the Network Connection [MQTT-2.2.2-2]
      return this._emitError(new Error(constants.requiredHeaderFlagsErrors[cmdIndex]))
    }
    this.packet.retain = (zero & constants.RETAIN_MASK) !== 0
    this.packet.qos = (zero >> constants.QOS_SHIFT) & constants.QOS_MASK
    if (this.packet.qos > 2) {
      return this._emitError(new Error('Packet must not have both QoS bits set to 1'))
    }
    this.packet.dup = (zero & constants.DUP_MASK) !== 0
    debug('_parseHeader: packet: %o', this.packet)

    this._list.consume(1)

    return true
  }

  _parseLength () {
    // There is at least one byte in the list
    const result = this._parseVarByteNum(true)

    if (result) {
      this.packet.length = result.value
      this._list.consume(result.bytes)
    }
    debug('_parseLength %d', result.value)
    return !!result
  }

  _parsePayload () {
    debug('_parsePayload: payload %O', this._list)
    let result = false

    // Do we have a payload? Do we have enough data to complete the payload?
    // PINGs have no payload
    if (this.packet.length === 0 || this._list.length >= this.packet.length) {
      this._pos = 0

      switch (this.packet.cmd) {
        case 'connect':
          this._parseConnect()
          break
        case 'connack':
          this._parseConnack()
          break
        case 'publish':
          this._parsePublish()
          break
        case 'puback':
        case 'pubrec':
        case 'pubrel':
        case 'pubcomp':
          this._parseConfirmation()
          break
        case 'subscribe':
          this._parseSubscribe()
          break
        case 'suback':
          this._parseSuback()
          break
        case 'unsubscribe':
          this._parseUnsubscribe()
          break
        case 'unsuback':
          this._parseUnsuback()
          break
        case 'pingreq':
        case 'pingresp':
          // These are empty, nothing to do
          break
        case 'disconnect':
          this._parseDisconnect()
          break
        case 'auth':
          this._parseAuth()
          break
        default:
          this._emitError(new Error('Not supported'))
      }

      result = true
    }
    debug('_parsePayload complete result: %s', result)
    return result
  }

  _parseConnect () {
    debug('_parseConnect')
    let topic // Will topic
    let payload // Will payload
    let password // Password
    let username // Username
    const flags = {}
    const packet = this.packet

    // Parse protocolId
    const protocolId = this._parseString()

    if (this.error) return
    if (protocolId === null) return this._emitError(new Error('Cannot parse protocolId'))
    if (protocolId !== 'MQTT' && protocolId !== 'MQIsdp') {
      return this._emitError(new Error('Invalid protocolId'))
    }

    packet.protocolId = protocolId

    // Parse constants version number
    if (this._overruns(1)) return this._emitError(new Error('Packet too short'))

    packet.protocolVersion = this._list.readUInt8(this._pos)

    if (packet.protocolVersion >= 128) {
      packet.bridgeMode = true
      packet.protocolVersion = packet.protocolVersion - 128
    }

    if (packet.protocolVersion !== 3 && packet.protocolVersion !== 4 && packet.protocolVersion !== 5) {
      return this._emitError(new Error('Invalid protocol version'), constants.parserErrorCodes.UNSUPPORTED_PROTOCOL_VERSION)
    }

    this._pos++

    if (this._overruns(1)) {
      return this._emitError(new Error('Packet too short'))
    }

    if (this._list.readUInt8(this._pos) & 0x1) {
      // The Server MUST validate that the reserved flag in the CONNECT Control Packet is set to zero and disconnect the Client if it is not zero [MQTT-3.1.2-3]
      return this._emitError(new Error('Connect flag bit 0 must be 0, but got 1'))
    }
    // Parse connect flags
    flags.username = (this._list.readUInt8(this._pos) & constants.USERNAME_MASK)
    flags.password = (this._list.readUInt8(this._pos) & constants.PASSWORD_MASK)
    flags.will = (this._list.readUInt8(this._pos) & constants.WILL_FLAG_MASK)

    // If the User Name Flag is set to 0, the Password Flag MUST be set to 0 [MQTT-3.1.2-22]; MQTT 5 drops this rule
    if (flags.password && !flags.username && packet.protocolVersion !== 5) {
      return this._emitError(new Error('Password Flag must be set to zero when User Name Flag is set to 0'))
    }

    const willRetain = !!(this._list.readUInt8(this._pos) & constants.WILL_RETAIN_MASK)
    const willQos = (this._list.readUInt8(this._pos) &
        constants.WILL_QOS_MASK) >> constants.WILL_QOS_SHIFT

    if (flags.will) {
      packet.will = {}
      packet.will.retain = willRetain
      packet.will.qos = willQos
    } else {
      if (willRetain) {
        return this._emitError(new Error('Will Retain Flag must be set to zero when Will Flag is set to 0'))
      }
      if (willQos) {
        return this._emitError(new Error('Will QoS must be set to zero when Will Flag is set to 0'))
      }
    }

    packet.clean = (this._list.readUInt8(this._pos) & constants.CLEAN_SESSION_MASK) !== 0
    this._pos++

    // Parse keepalive
    packet.keepalive = this._parseNum()
    if (packet.keepalive === -1) return this._emitError(new Error('Packet too short'))

    // parse properties
    if (packet.protocolVersion === 5) {
      if (!this._parsePropertiesInto(packet)) return
    }
    // Parse clientId
    const clientId = this._parseString()
    if (this.error) return
    if (clientId === null) return this._emitError(new Error('Packet too short'))
    packet.clientId = clientId
    debug('_parseConnect: packet.clientId: %s', packet.clientId)

    if (flags.will) {
      if (packet.protocolVersion === 5) {
        if (!this._parsePropertiesInto(packet.will)) return
      }
      // Parse will topic
      topic = this._parseString()
      if (this.error) return
      if (topic === null) return this._emitError(new Error('Cannot parse will topic'))
      packet.will.topic = topic
      debug('_parseConnect: packet.will.topic: %s', packet.will.topic)

      // Parse will payload
      payload = this._parseBuffer()
      if (payload === null) return this._emitError(new Error('Cannot parse will payload'))
      packet.will.payload = payload
      debug('_parseConnect: packet.will.paylaod: %s', packet.will.payload)
    }

    // Parse username
    if (flags.username) {
      username = this._parseString()
      if (this.error) return
      if (username === null) return this._emitError(new Error('Cannot parse username'))
      packet.username = username
      debug('_parseConnect: packet.username: %s', packet.username)
    }

    // Parse password
    if (flags.password) {
      password = this._parseBuffer()
      if (password === null) return this._emitError(new Error('Cannot parse password'))
      packet.password = password
    }
    // need for right parse auth packet and self set up
    this.settings = packet
    debug('_parseConnect: complete')
    return packet
  }

  _parseConnack () {
    debug('_parseConnack')
    const packet = this.packet

    // Flags and a reason/return code are always present; CONNACK has no omitted form (MQTT-5 §3.2.2).
    if (packet.length < 2) return this._malformed('packet too short')

    const flags = this._parseByte()
    if (flags > 1) {
      return this._emitError(new Error('Invalid connack flags, bits 7-1 must be set to 0'))
    }
    packet.sessionPresent = !!(flags & constants.SESSIONPRESENT_MASK)

    if (this.settings.protocolVersion === 5) {
      packet.reasonCode = this._parseByte()
      // A v4-only server refusing a v5 CONNECT replies without a property block.
      if (packet.length >= 3) {
        if (!this._parsePropertiesInto(packet)) return
      }
    } else {
      packet.returnCode = this._parseByte()
    }

    debug('_parseConnack: complete')
  }

  _parsePublish () {
    debug('_parsePublish')
    const packet = this.packet
    packet.topic = this._parseString()

    if (this.error) return
    if (packet.topic === null) return this._emitError(new Error('Cannot parse topic'))

    // Parse messageId
    if (packet.qos > 0) if (!this._parseMessageId()) { return }

    // Properties mqtt 5
    if (this.settings.protocolVersion === 5) {
      if (!this._parsePropertiesInto(packet)) return
    }

    packet.payload = this._list.slice(this._pos, packet.length)
    debug('_parsePublish: payload from buffer list: %o', packet.payload)
  }

  _parseSubscribe () {
    debug('_parseSubscribe')
    const packet = this.packet
    let topic
    let options
    let qos
    let rh
    let rap
    let nl
    let subscription

    packet.subscriptions = []

    if (packet.length <= 0) { return this._malformed('no payload specified') }

    if (!this._parseMessageId()) { return }

    // Properties mqtt 5
    if (this.settings.protocolVersion === 5) {
      if (!this._parsePropertiesInto(packet)) return
    }

    while (!this._overruns(1)) {
      // Parse topic (at least 1 byte of Subscription Options must remain after it)
      this._truncated = false
      this._limit = packet.length - 1
      topic = this._parseString()
      this._limit = -1
      if (!this._truncated && this._pos >= packet.length) return this._emitError(new Error('Malformed Subscribe Payload'))
      if (this.error) return
      if (topic === null) return this._emitError(new Error('Cannot parse topic'))

      options = this._parseByte()

      if (this.settings.protocolVersion === 5) {
        if (options & 0xc0) {
          return this._emitError(new Error('Invalid subscribe topic flag bits, bits 7-6 must be 0'))
        }
      } else {
        if (options & 0xfc) {
          return this._emitError(new Error('Invalid subscribe topic flag bits, bits 7-2 must be 0'))
        }
      }

      qos = options & constants.SUBSCRIBE_OPTIONS_QOS_MASK
      if (qos > 2) {
        return this._emitError(new Error('Invalid subscribe QoS, must be <= 2'))
      }
      nl = ((options >> constants.SUBSCRIBE_OPTIONS_NL_SHIFT) & constants.SUBSCRIBE_OPTIONS_NL_MASK) !== 0
      rap = ((options >> constants.SUBSCRIBE_OPTIONS_RAP_SHIFT) & constants.SUBSCRIBE_OPTIONS_RAP_MASK) !== 0
      rh = (options >> constants.SUBSCRIBE_OPTIONS_RH_SHIFT) & constants.SUBSCRIBE_OPTIONS_RH_MASK

      if (rh > 2) {
        return this._emitError(new Error('Invalid retain handling, must be <= 2'))
      }

      subscription = { topic, qos }

      // mqtt 5 options
      if (this.settings.protocolVersion === 5) {
        subscription.nl = nl
        subscription.rap = rap
        subscription.rh = rh
      } else if (this.settings.bridgeMode) {
        subscription.rh = 0
        subscription.rap = true
        subscription.nl = true
      }

      // Push pair to subscriptions
      debug('_parseSubscribe: push subscription `%s` to subscription', subscription)
      packet.subscriptions.push(subscription)
    }

    // At least one topic filter, every version [MQTT-3.8.3-3].
    if (!packet.subscriptions.length) return this._malformed('no topic filters specified')
  }

  _parseSuback () {
    debug('_parseSuback')
    const packet = this.packet
    this.packet.granted = []

    if (packet.length <= 0) { return this._malformed('no payload specified') }

    if (!this._parseMessageId()) { return }

    // Properties mqtt 5
    if (this.settings.protocolVersion === 5) {
      if (!this._parsePropertiesInto(packet)) return
    }

    // Parse granted QoSes
    while (!this._overruns(1)) {
      const code = this._parseByte()
      if (this.settings.protocolVersion === 5) {
        if (!constants.MQTT5_SUBACK_CODES[code]) {
          return this._emitError(new Error('Invalid suback code'))
        }
      } else {
        if (code > 2 && code !== 0x80) {
          return this._emitError(new Error('Invalid suback QoS, must be 0, 1, 2 or 128'))
        }
      }
      this.packet.granted.push(code)
    }

    // One return/reason code per subscription, 3.1.1 and 5.0 alike (§3.9.3 in both).
    if (!packet.granted.length) return this._malformed('no reason codes specified')
  }

  _parseUnsubscribe () {
    debug('_parseUnsubscribe')
    const packet = this.packet

    packet.unsubscriptions = []

    if (packet.length <= 0) { return this._malformed('no payload specified') }

    // Parse messageId
    if (!this._parseMessageId()) { return }

    // Properties mqtt 5
    if (this.settings.protocolVersion === 5) {
      if (!this._parsePropertiesInto(packet)) return
    }

    while (!this._overruns(1)) {
      // Parse topic
      const topic = this._parseString()
      if (this.error) return
      if (topic === null) return this._emitError(new Error('Cannot parse topic'))

      // Push topic to unsubscriptions
      debug('_parseUnsubscribe: push topic `%s` to unsubscriptions', topic)
      packet.unsubscriptions.push(topic)
    }

    // At least one topic filter [MQTT-3.10.3-2].
    if (!packet.unsubscriptions.length) return this._malformed('no topic filters specified')
  }

  _parseUnsuback () {
    debug('_parseUnsuback')
    const packet = this.packet
    if ((this.settings.protocolVersion === 3 ||
      this.settings.protocolVersion === 4) && packet.length !== 2) {
      return this._malformed('payload length must be 2')
    }
    if (packet.length <= 0) { return this._malformed('no payload specified') }

    if (!this._parseMessageId()) { return }

    // Properties mqtt 5
    if (this.settings.protocolVersion === 5) {
      if (!this._parsePropertiesInto(packet)) return
      // Parse granted QoSes
      packet.granted = []

      while (!this._overruns(1)) {
        const code = this._parseByte()
        if (!constants.MQTT5_UNSUBACK_CODES[code]) {
          return this._emitError(new Error('Invalid unsuback code'))
        }
        this.packet.granted.push(code)
      }

      // One reason code per unsubscription (MQTT-5 §3.11.3); a 3.1.1 UNSUBACK has none.
      if (!packet.granted.length) return this._malformed('no reason codes specified')
    }
  }

  // parse packets like puback, pubrec, pubrel, pubcomp
  _parseConfirmation () {
    debug('_parseConfirmation: packet.cmd: `%s`', this.packet.cmd)
    const cmd = this.packet.cmd

    if (!this._parseMessageId()) { return }

    if (this.settings.protocolVersion === 5) {
      const codes = cmd === 'puback' || cmd === 'pubrec'
        ? constants.MQTT5_PUBACK_PUBREC_CODES
        : constants.MQTT5_PUBREL_PUBCOMP_CODES
      if (!this._parseReasonCodeAndProperties(codes)) return
    }

    return true
  }

  // The optional reason code and properties that close the PUBACK family, DISCONNECT and AUTH,
  // counted from what is left of the packet (MQTT-5 §3.4.2.2.1, §3.14.2.2.1; AUTH is read the same way).
  _parseReasonCodeAndProperties (codes) {
    const packet = this.packet
    const left = packet.length - this._pos

    if (left > 0) {
      packet.reasonCode = this._parseByte()
      if (!codes[packet.reasonCode]) {
        return this._emitError(new Error('Invalid ' + packet.cmd + ' reason code'))
      }
    } else {
      packet.reasonCode = 0
    }

    if (left >= 2) return this._parsePropertiesInto(packet)
    return true
  }

  // parse disconnect packet
  _parseDisconnect () {
    debug('_parseDisconnect')

    if (this.settings.protocolVersion === 5) {
      if (!this._parseReasonCodeAndProperties(constants.MQTT5_DISCONNECT_CODES)) return
    }

    debug('_parseDisconnect result: true')
    return true
  }

  // parse auth packet
  _parseAuth () {
    debug('_parseAuth')

    if (this.settings.protocolVersion !== 5) {
      return this._emitError(new Error('Not supported auth packet for this version MQTT'))
    }

    if (!this._parseReasonCodeAndProperties(constants.MQTT5_AUTH_CODES)) return

    debug('_parseAuth: result: true')
    return true
  }

  _parseMessageId () {
    const packet = this.packet

    packet.messageId = this._parseNum()

    if (packet.messageId === -1) {
      this._malformed('cannot parse messageId')
      return false
    }

    debug('_parseMessageId: packet.messageId %d', packet.messageId)
    return true
  }

  // packet.length is -1 until the Remaining Length has been read.
  _inPayload () {
    return this.packet.length !== -1
  }

  // True when reading `n` more bytes would cross the packet or the buffer. The payload is fully
  // buffered, so crossing the packet is Malformed (MQTT-5 §4.13); _truncated lets a property read report it.
  _overruns (n) {
    const end = this._pos + n
    if (this._inPayload() && end > this.packet.length) {
      this._truncated = true
      return true
    }
    return end > this._list.length
  }

  _parseString () {
    const length = this._parseNum()

    if (length === -1 || this._overruns(length)) return null
    if (length === 0) return ''

    const end = this._pos + length
    if (this._limit !== -1 && end > this._limit) {
      this._pos = end
      return null
    }

    const buf = this._list.slice(this._pos, end)
    this._pos = end

    // Fast path for short pure-ASCII strings (0x01..0x7F), avoiding WebIDL TextDecoder overhead on common topics/ClientIds.
    if (length <= 64 && isNonNullAscii(buf)) {
      const result = buf.toString('latin1')
      debug('_parseString: result: %s', result)
      return result
    }

    // A UTF-8 encoded string MUST NOT include an encoding of the null character U+0000 [MQTT-1.5.3-2].
    if (buf.includes(0)) {
      this._malformed('UTF-8 string must not contain null character (U+0000)')
      return null
    }

    let result
    try {
      // Character data in a UTF-8 encoded string MUST be well-formed UTF-8 [MQTT-1.5.3-1].
      result = utf8Decoder.decode(buf)
    } catch {
      this._malformed('invalid UTF-8 string')
      return null
    }

    debug('_parseString: result: %s', result)
    return result
  }

  _parseStringPair () {
    debug('_parseStringPair')
    const name = this._parseString()
    if (name === null) return
    const value = this._parseString()
    if (value === null) return
    return { name, value }
  }

  _parseBuffer () {
    const length = this._parseNum()

    if (length === -1 || this._overruns(length)) return null

    const result = this._list.slice(this._pos, this._pos + length)

    this._pos += length
    debug('_parseBuffer: result: %o', result)
    return result
  }

  _parseNum () {
    if (this._overruns(2)) return -1

    const result = this._list.readUInt16BE(this._pos)
    this._pos += 2
    debug('_parseNum: result: %s', result)
    return result
  }

  _parse4ByteNum () {
    if (this._overruns(4)) return -1

    const result = this._list.readUInt32BE(this._pos)
    this._pos += 4
    debug('_parse4ByteNum: result: %s', result)
    return result
  }

  _parseVarByteNum (fullInfoFlag) {
    debug('_parseVarByteNum')
    const maxBytes = 4
    let bytes = 0
    let mul = 1
    let value = 0
    let result = false
    let current
    const start = this._pos
    while (bytes < maxBytes && !this._overruns(bytes + 1)) {
      current = this._list.readUInt8(start + bytes++)
      value += mul * (current & constants.VARBYTEINT_MASK)
      mul *= 0x80

      if ((current & constants.VARBYTEINT_FIN_MASK) === 0) {
        result = true
        break
      }
    }

    // In the payload no more bytes are coming, so an unfinished varint is malformed.
    if (!result && ((bytes === maxBytes && this._list.length >= bytes) || this._inPayload())) {
      this._malformed('invalid variable byte integer')
    }

    // The header phase re-reads from _pos 0 until the whole varint has arrived.
    if (this._inPayload()) {
      this._pos += bytes
    }

    if (result) {
      if (fullInfoFlag) {
        result = { bytes, value }
      } else {
        result = value
      }
    } else {
      result = false
    }

    debug('_parseVarByteNum: result: %o', result)
    return result
  }

  _parseByte () {
    let result
    if (!this._overruns(1)) {
      result = this._list.readUInt8(this._pos)
      this._pos++
    }
    debug('_parseByte: result: %o', result)
    return result
  }

  _parseByType (type) {
    debug('_parseByType: type: %s', type)
    switch (type) {
      case 'byte': {
        return this._parseByte() !== 0
      }
      case 'int8': {
        return this._parseByte()
      }
      case 'int16': {
        return this._parseNum()
      }
      case 'int32': {
        return this._parse4ByteNum()
      }
      case 'var': {
        return this._parseVarByteNum()
      }
      case 'string': {
        return this._parseString()
      }
      case 'pair': {
        return this._parseStringPair()
      }
      case 'binary': {
        return this._parseBuffer()
      }
    }
  }

  // Reads the property block into `target`, or returns false once the error is
  // emitted. Every caller must stop parsing on false.
  _parsePropertiesInto (target) {
    const properties = this._parseProperties()
    if (!properties) return false
    if (Object.getOwnPropertyNames(properties).length) {
      target.properties = properties
    }
    return true
  }

  _parseProperties () {
    debug('_parseProperties')
    this._truncated = false
    const length = this._parseVarByteNum()
    // `0` is a valid length; false means the varint failed and has already emitted.
    if (length === false) return
    const end = this._pos + length
    if (end > this.packet.length) return this._malformed('property length exceeds remaining length')

    const prevLimit = this._limit
    this._limit = end
    try {
      const result = {}
      while (this._pos < end) {
        const type = this._parseByte()
        if (!type) return this._emitError(new Error('Cannot parse property code type'))
        const name = constants.propertiesCodes[type]
        if (!name) return this._emitError(new Error('Unknown property'))
        const value = this._parseByType(constants.propertiesTypes[name])
        // A reader that failed on its own has already emitted; never emit twice.
        if (this.error) return
        if (this._truncated || this._pos > end) {
          return this._malformed('property ' + name + ' exceeds the property length')
        }
        // user properties process
        if (name === 'userProperties') {
          if (!result[name]) {
            result[name] = Object.create(null)
          }
          if (result[name][value.name] !== undefined) {
            if (Array.isArray(result[name][value.name])) {
              result[name][value.name].push(value.value)
            } else {
              const currentValue = result[name][value.name]
              result[name][value.name] = [currentValue]
              result[name][value.name].push(value.value)
            }
          } else {
            result[name][value.name] = value.value
          }
          continue
        }
        if (result[name]) {
          if (Array.isArray(result[name])) {
            result[name].push(value)
          } else {
            result[name] = [result[name]]
            result[name].push(value)
          }
        } else {
          result[name] = value
        }
      }
      return result
    } finally {
      this._limit = prevLimit
    }
  }

  _newPacket () {
    debug('_newPacket')
    if (this.packet) {
      this._list.consume(this.packet.length)
      debug('_newPacket: parser emit packet: packet.cmd: %s, packet.payload: %s, packet.length: %d', this.packet.cmd, this.packet.payload, this.packet.length)
      this.emit('packet', this.packet)
    }
    debug('_newPacket: new packet')
    this.packet = new Packet()

    this._pos = 0
    this._truncated = false
    this._limit = -1

    return true
  }

  // code and cmd let consumers react without matching on the message text.
  _emitError (err, code = constants.parserErrorCodes.MALFORMED_PACKET) {
    err.code = code
    err.cmd = this.packet.cmd
    debug('_emitError', err)
    this.error = err
    this.emit('error', err)
  }

  _malformed (reason) {
    return this._emitError(new Error('Malformed ' + this.packet.cmd + ', ' + reason))
  }
}

export default Parser
