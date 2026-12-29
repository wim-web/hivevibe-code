import { createContext, useContext, useLayoutEffect, useState } from 'react'

export const PhoneContext = createContext(false)
export function usePhone() {
  return useContext(PhoneContext)
}

export function useDevice() {
  const [phone, setPhone] = useState(() => matchMedia('(pointer: coarse)').matches)
  useLayoutEffect(() => window.lifecycle.onPhoneMode?.(setPhone), [])
  useLayoutEffect(() => {
    const root = document.documentElement
    root.toggleAttribute('data-phone', phone)
    if (!phone) return
    const viewport = window.visualViewport
    function resize() {
      root.style.setProperty('--usable-height', (viewport?.height ?? innerHeight) + 'px')
      root.style.setProperty('--viewport-top', (viewport?.offsetTop ?? 0) + 'px')
    }
    resize()
    viewport?.addEventListener('resize', resize)
    viewport?.addEventListener('scroll', resize)
    return () => {
      viewport?.removeEventListener('resize', resize)
      viewport?.removeEventListener('scroll', resize)
      root.style.removeProperty('--usable-height')
      root.style.removeProperty('--viewport-top')
    }
  }, [phone])
  return phone
}
