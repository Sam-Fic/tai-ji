/**
 * design 评论线程四态 workflow（adapter 内部私有拆分，不是公共端口）。
 *
 * 状态：open → applying → needs_review → resolved；表外转移 fail-fast（throw）。
 * 与 DeliveryRecord 四态正交（投递回执不表内转移，delivered 行负责 open→applying）。
 */
import { defineStateMachine } from '@zhushanwen/state-machine'

export const DESIGN_THREAD_STATES = ['open', 'applying', 'needs_review', 'resolved'] as const
export type DesignThreadState = (typeof DESIGN_THREAD_STATES)[number]

export const designThreadMachine = defineStateMachine({
  name: 'design-comment-thread',
  states: {
    open: {},
    applying: {},
    needs_review: {},
    resolved: {},
  },
  initial: 'open',
  events: {
    delivered: {},
    respond_adopted: {},
    respond_rejected: {},
    accept: {},
    resolve: {},
    reopen: {},
  },
  transitions: [
    { from: 'open', on: 'delivered', to: 'applying' },
    { from: 'applying', on: 'respond_adopted', to: 'needs_review' },
    { from: 'applying', on: 'respond_rejected', to: 'open' },
    { from: 'needs_review', on: 'accept', to: 'resolved' },
    { from: ['open', 'applying', 'needs_review'], on: 'resolve', to: 'resolved' },
    { from: ['resolved', 'needs_review'], on: 'reopen', to: 'open' },
  ],
  errorPolicy: 'throw',
})
