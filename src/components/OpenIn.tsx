import { Show } from 'solid-js'
import { Dynamic } from 'solid-js/web'
import { SquareArrowOutUpRight } from '../icons.ts'
import { openersFor, type Opener, type Target } from '../openers.ts'
import { showError } from './Popover.tsx'
import { Menu, ghostClass } from './ui.tsx'

/**
 * Opens a file or folder outside Badger: in your editor, or your file manager (src/openers.ts). A button for the one
 * place there is, or a menu of them; nothing where there's none.
 */
export function OpenIn(props: {
  target: Target
  size?: 'sm' | 'md'
  /** The button's look; a ghost button's by default. */
  buttonClass?: (open: boolean) => string
  align?: 'left' | 'right'
  placement?: 'top' | 'bottom'
}) {
  const openers = () => openersFor(props.target)
  const buttonClass = (open: boolean) => props.buttonClass?.(open) ?? ghostClass(props.size, open)
  const iconClass = () => (props.size === 'sm' ? 'size-3' : 'size-3.5')
  const run = async (o: Opener, from: Element) => {
    try {
      await o.open(props.target)
    } catch (e) {
      showError(`Couldn’t ${o.label[0].toLowerCase()}${o.label.slice(1)}`, (e as Error).message, from)
    }
  }
  let root!: HTMLDivElement

  return (
    <Show when={openers().length}>
      <Show
        when={openers().length > 1}
        fallback={
          <button type="button" title={openers()[0].label} onClick={(e) => run(openers()[0], e.currentTarget)} class={buttonClass(false)}>
            <Dynamic component={openers()[0].icon} class={iconClass()} />
          </button>
        }
      >
        <div ref={root} class="contents">
          <Menu
            items={openers().map((o) => ({ label: o.label }))}
            onPick={(i) => run(openers()[i], root.querySelector('button') ?? root)}
            title="Open in…"
            align={props.align ?? 'right'}
            placement={props.placement ?? 'bottom'}
            class="w-48"
            triggerClass={buttonClass}
            trigger={() => <SquareArrowOutUpRight class={iconClass()} />}
          />
        </div>
      </Show>
    </Show>
  )
}
