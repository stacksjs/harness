import { expect, test } from 'bun:test'
import { encodeTerminalModifier } from '../src/browser-terminal-dock'

test('terminal toolbar modifiers encode control bytes and modified arrows', () => {
  for (const [key, expected] of Object.entries({
    u: '\x15', C: '\x03', '@': '\x00', '[': '\x1b', '\\': '\x1c',
    ']': '\x1d', '^': '\x1e', _: '\x1f', '?': '\x7f',
  })) {
    expect(encodeTerminalModifier(key, 'ctrl', true)).toBe(expected)
  }
  expect(encodeTerminalModifier('\x1b[D', 'ctrl', true)).toBe('\x1b[1;5D')
  expect(encodeTerminalModifier('\x1b[C', 'meta', false)).toBe('\x1b[1;3C')
  expect(encodeTerminalModifier('f', 'meta', false)).toBe('\x1bf')
  expect(encodeTerminalModifier('é終', 'meta', true)).toBe('é終')
  for (const key of ['\r', '\t', '\x1b', '\x7f']) {
    expect(encodeTerminalModifier(key, 'meta', false)).toBe('\x1b' + key)
  }
})

test('terminal paste uses Cmd+V on a Mac host and Ctrl+V on other hosts', () => {
  expect(encodeTerminalModifier('v', 'meta', true)).toBeNull()
  expect(encodeTerminalModifier('V', 'ctrl', false)).toBeNull()
  expect(encodeTerminalModifier('v', 'ctrl', true)).toBe('\x16')
  expect(encodeTerminalModifier('v', 'meta', false)).toBe('\x1bv')
})
