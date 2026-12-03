import * as React from "react"

export function useLeave(leave: () => void) {
  const mounted = React.useRef(false)
  const latest = React.useRef(leave)
  React.useEffect(() => {
    latest.current = leave
  })
  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      setTimeout(() => {
        if (!mounted.current) latest.current()
      }, 0)
    }
  }, [])
  return mounted
}
