import assert from 'node:assert/strict'
import test from 'node:test'

import { acceleratorFromKeyboardEvent, shortcutAction } from '../src/shortcut-capture.js'

test('Escape, Tab and pure modifier presses are never persisted', () => {
  for (const key of ['Escape', 'Tab', 'Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']) {
    assert.equal(acceleratorFromKeyboardEvent({ key }), null, key)
  }
})

test('auto-repeat and IME composition cannot overwrite a shortcut', () => {
  assert.equal(acceleratorFromKeyboardEvent({ key: 'k', repeat: true }), null)
  assert.equal(acceleratorFromKeyboardEvent({ key: 'k', isComposing: true }), null)
  assert.equal(acceleratorFromKeyboardEvent({ key: 'k', keyCode: 229 }), null)
  assert.equal(acceleratorFromKeyboardEvent({}), null)
})

test('regular keys keep the existing accelerator format', () => {
  assert.equal(acceleratorFromKeyboardEvent({ key: 'k' }), 'K')
  assert.equal(acceleratorFromKeyboardEvent({ key: 'k', ctrlKey: true, shiftKey: true }), 'CommandOrControl+Shift+K')
  assert.equal(acceleratorFromKeyboardEvent({ key: 'k', metaKey: true, altKey: true }), 'CommandOrControl+Alt+K')
  assert.equal(acceleratorFromKeyboardEvent({ key: 'F5' }), 'F5')
  assert.equal(acceleratorFromKeyboardEvent({ key: 'ArrowUp' }), 'ArrowUp')
})

test('library undo respects input, modal, IME and default prevention', () => {
  const shortcuts = { 'undo-library': 'CommandOrControl+Z' }
  const event = { key: 'z', ctrlKey: true, target: {} }
  assert.equal(shortcutAction(event, shortcuts), 'undo-library')
  assert.equal(shortcutAction(event, shortcuts, true), null)
  assert.equal(shortcutAction({ ...event, isComposing: true }, shortcuts), null)
  assert.equal(shortcutAction({ ...event, keyCode: 229 }, shortcuts), null)
  assert.equal(shortcutAction({ ...event, defaultPrevented: true }, shortcuts), null)
  assert.equal(shortcutAction({ ...event, target: { isContentEditable: true } }, shortcuts), null)
  assert.equal(shortcutAction({ ...event, target: { closest: () => ({}) } }, shortcuts), null)
})

test('Backspace is the explicit clear gesture', () => {
  assert.equal(acceleratorFromKeyboardEvent({ key: 'Backspace' }), '')
  assert.equal(acceleratorFromKeyboardEvent({ key: 'Backspace', repeat: true }), null)
})
