/**
 * common error handler
 *
 * A notification title has room for one line. Errors here used to arrive as
 * `message` = the raw status name ("Failure") with the entire stack printed as
 * the body, which is both unreadable and useless: the user cannot tell which
 * file failed, and the frames describe our internals, not their problem.
 *
 * So: the title is the sentence we want the user to read (`e.userMessage` when
 * a caller has one), and the body is capped at a few frames with the full
 * stack still reachable via the title tooltip and the console.
 */

import { notification } from '../components/common/notification'

const MAX_FRAMES = 3

const shortStack = (stack) => {
  if (!stack) {
    return ''
  }
  const lines = String(stack).split('\n').filter(Boolean)
  if (lines.length <= MAX_FRAMES + 1) {
    return lines.join('\n')
  }
  return lines.slice(0, MAX_FRAMES + 1).join('\n') + '\n…'
}

const firstLine = (text) => {
  const line = String(text || '').split('\n')[0].trim()
  return line
}

export default (e) => {
  const {
    message = 'error',
    stack,
    userMessage
  } = e
  const detail = e.description
  console.error(e)
  const title = firstLine(userMessage || message) || 'error'
  let description
  if (detail) {
    description = (
      <div className='common-err-desc'>{detail}</div>
    )
  } else if (stack) {
    description = (
      <div className='common-err-desc' title={stack}>
        {shortStack(stack)}
      </div>
    )
  }
  notification.error({
    message: title,
    description,
    duration: 55
  })
}
