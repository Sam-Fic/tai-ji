import type {
  UpdateActionReceipt,
  UpdateErrorSnapshot,
  UpdateProgressFrame,
  UpdateStatusSnapshot,
} from '@taiji/shared'
import {
  UPDATE_CHECK_FRAME_TYPE,
  UPDATE_DOWNLOAD_FRAME_TYPE,
  UPDATE_ERROR_FRAME_TYPE,
  UPDATE_INSTALL_FRAME_TYPE,
  UPDATE_PROGRESS_FRAME_TYPE,
  UPDATE_STATUS_FRAME_TYPE,
} from '@taiji/shared'
import { command } from '../request'
import * as events from '../events'

export async function getStatus(): Promise<UpdateStatusSnapshot> {
  return command(UPDATE_STATUS_FRAME_TYPE, {})
}

export async function check(force?: boolean): Promise<UpdateStatusSnapshot> {
  return command(UPDATE_CHECK_FRAME_TYPE, force === undefined ? {} : { force })
}

export async function download(): Promise<UpdateActionReceipt> {
  return command(UPDATE_DOWNLOAD_FRAME_TYPE, {})
}

export async function install(): Promise<UpdateActionReceipt> {
  return command(UPDATE_INSTALL_FRAME_TYPE, {})
}

export function onReceipt(handler: (receipt: UpdateActionReceipt) => void): () => void {
  return events.onGlobalType(UPDATE_INSTALL_FRAME_TYPE, (msg) => {
    handler(msg.payload)
  })
}

export function onProgress(handler: (frame: UpdateProgressFrame) => void): () => void {
  return events.onGlobalType(UPDATE_PROGRESS_FRAME_TYPE, (msg) => {
    handler(msg.payload)
  })
}

export function onError(handler: (snapshot: UpdateErrorSnapshot) => void): () => void {
  return events.onGlobalType(UPDATE_ERROR_FRAME_TYPE, (msg) => {
    handler(msg.payload)
  })
}
