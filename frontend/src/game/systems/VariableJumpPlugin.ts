import Phaser from 'phaser';

export const QUICK_TAP_VELOCITY = -850;
export const HOLD_START_DELAY_MS = 45;
export const MAX_HOLD_MS = 320;
export const HOLD_UPWARD_ACCELERATION = 650;
export const MAX_HELD_UPWARD_VELOCITY = -1100;

const WORLD_GRAVITY = 2100;
const RISE_GRAVITY_OFFSET = -300;
const FALL_GRAVITY_OFFSET = 700;

interface VariableJumpState {
  pointerHeld: boolean;
  jumpStartedAt: number;
}

const states = new WeakMap<object, VariableJumpState>();
let installed = false;

function stateFor(scene: object): VariableJumpState {
  let state = states.get(scene);
  if (!state) {
    state = { pointerHeld: false, jumpStartedAt: 0 };
    states.set(scene, state);
  }
  return state;
}

export interface QuickTapArc {
  peakPx: number;
  totalAirMs: number;
  horizontalRangeAtSpeed: (speed: number) => number;
}

/** The quick-tap arc remains the fairness baseline. */
export function quickTapJumpArc(): QuickTapArc {
  const initialVelocity = Math.abs(QUICK_TAP_VELOCITY);
  const riseGravity = WORLD_GRAVITY + RISE_GRAVITY_OFFSET;
  const fallGravity = WORLD_GRAVITY + FALL_GRAVITY_OFFSET;
  const ascent = initialVelocity / riseGravity;
  const peakPx = (initialVelocity * initialVelocity) / (2 * riseGravity);
  const descent = Math.sqrt((2 * peakPx) / fallGravity);
  return {
    peakPx,
    totalAirMs: (ascent + descent) * 1000,
    horizontalRangeAtSpeed: (speed: number) => speed * (ascent + descent),
  };
}

export const QUICK_TAP_SAFE_OBSTACLE_HEIGHT = Math.floor(quickTapJumpArc().peakPx * 0.68);

/**
 * Tap gives the approved lower jump. Holding gives a modestly higher ceiling,
 * while all required obstacle validation still uses the lower quick-tap arc.
 */
export function installVariableJump(
  GameSceneClass: { prototype: object },
  HUDSceneClass: { prototype: object },
): void {
  if (installed) return;
  installed = true;

  const gameProto = GameSceneClass.prototype as any;

  const originalCreate = gameProto.create;
  gameProto.create = function (...args: unknown[]) {
    const result = originalCreate.apply(this, args);
    this.jumpVelocity = QUICK_TAP_VELOCITY;
    states.set(this, { pointerHeld: false, jumpStartedAt: 0 });

    const originalTryJump = this.tryJump;
    const originalExecute = this.executeJumpIfPossible;
    // Track the actual launch, including a buffered jump that fires on landing.
    this.executeJumpIfPossible = (...jumpArgs: unknown[]) => {
      const before = Number(this.corgi?.body?.velocity?.y) || 0;
      const result = originalExecute.apply(this, jumpArgs);
      const after = Number(this.corgi?.body?.velocity?.y) || 0;
      if (after < -100 && after < before - 100) {
        stateFor(this).jumpStartedAt = Number(this.time?.now) || 0;
      }
      return result;
    };
    this.input?.off?.('pointerdown', originalTryJump, this);
    this.input?.keyboard?.off?.('keydown-SPACE', originalTryJump, this);
    this.input?.keyboard?.off?.('keydown-UP', originalTryJump, this);

    this.tryJump = (...jumpArgs: unknown[]) => {
      const state = stateFor(this);
      if ((jumpArgs[0] as { repeat?: boolean } | undefined)?.repeat) return;
      state.pointerHeld = true;
      const beforeVelocity = Number(this.corgi?.body?.velocity?.y) || 0;
      const jumpResult = originalTryJump.apply(this, jumpArgs);
      const afterVelocity = Number(this.corgi?.body?.velocity?.y) || 0;
      if (afterVelocity <= QUICK_TAP_VELOCITY + 5 && afterVelocity < beforeVelocity - 100) {
        state.jumpStartedAt = Number(this.time?.now) || 0;
      }
      return jumpResult;
    };

    this.input?.on?.('pointerdown', this.tryJump, this);
    this.input?.keyboard?.on?.('keydown-SPACE', this.tryJump, this);
    this.input?.keyboard?.on?.('keydown-UP', this.tryJump, this);

    const release = () => this.releaseJump?.();
    this.input?.on?.('pointerup', release);
    this.input?.on?.('pointerupoutside', release);
    this.input?.keyboard?.on?.('keyup-SPACE', release);
    this.input?.keyboard?.on?.('keyup-UP', release);
    // Restore instance methods before another create wraps them again.
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.tryJump = originalTryJump;
      this.executeJumpIfPossible = originalExecute;
      release();
    });
    this.events.on(Phaser.Scenes.Events.PAUSE, release);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.events.off(Phaser.Scenes.Events.PAUSE, release);
    });
    return result;
  };

  gameProto.releaseJump = function (): void {
    stateFor(this).pointerHeld = false;
  };

  const originalUpdate = gameProto.update;
  gameProto.update = function (time: number, delta: number, ...args: unknown[]) {
    const result = originalUpdate.call(this, time, delta, ...args);
    const state = stateFor(this);
    const elapsed = time - state.jumpStartedAt;
    const body = this.corgi?.body as Phaser.Physics.Arcade.Body | undefined;

    if (
      state.pointerHeld
      && state.jumpStartedAt > 0
      && elapsed >= HOLD_START_DELAY_MS
      && elapsed <= MAX_HOLD_MS
      && body
      && body.velocity.y < 0
      && !this.ended
    ) {
      const boost = HOLD_UPWARD_ACCELERATION * Math.min(50, Math.max(0, delta)) / 1000;
      body.setVelocityY(Math.max(MAX_HELD_UPWARD_VELOCITY, body.velocity.y - boost));
    }

    if (elapsed > MAX_HOLD_MS) state.pointerHeld = false;
    return result;
  };

  const hudProto = HUDSceneClass.prototype as any;
  const originalHudCreate = hudProto.create;
  hudProto.create = function (...args: unknown[]) {
    const result = originalHudCreate.apply(this, args);
    const children = this.children?.list ?? [];
    const gameScene = this.scene.get('GameScene') as any;
    const jumpHit = children.find(
      (child: any) => child?.getData?.('testId') === 'hud-jump-button',
    );
    jumpHit?.on?.('pointerup', () => gameScene.releaseJump?.());
    jumpHit?.on?.('pointerout', () => gameScene.releaseJump?.());

    const paw = children.find(
      (child: any) => child?.getData?.('testId') === 'hud-jump-button-art',
    ) as Phaser.GameObjects.Image | undefined;
    const pawBackground = children.find(
      (child: any) => child instanceof Phaser.GameObjects.Graphics && child.depth === 49,
    ) as Phaser.GameObjects.Graphics | undefined;

    const pawX = 360;
    const pawY = 1050;
    const pawRadius = 96;

    if (pawBackground) {
      pawBackground.clear();
      pawBackground.fillStyle(0x18223a, 0.5);
      pawBackground.fillCircle(pawX + 3, pawY + 6, pawRadius);
      pawBackground.fillStyle(0xffffff, 0.55);
      pawBackground.fillCircle(pawX, pawY, pawRadius);
      pawBackground.fillStyle(0xffffff, 0.35);
      pawBackground.fillCircle(
        pawX - pawRadius * 0.3,
        pawY - pawRadius * 0.3,
        pawRadius * 0.55,
      );
      pawBackground.lineStyle(6, 0xffffff, 0.9);
      pawBackground.strokeCircle(pawX, pawY, pawRadius);
    }

    if (paw) {
      this.tweens?.killTweensOf?.(paw);
      paw.setPosition(pawX, pawY);
      paw.setDisplaySize(188, 188);
      this.tweens?.add?.({
        targets: paw,
        scale: paw.scale * 1.03,
        duration: 900,
        yoyo: true,
        repeat: -1,
        ease: 'Sine.easeInOut',
      });
    }

    const label = children.find(
      (child: any) => child instanceof Phaser.GameObjects.Text && child.text === 'TAP TO JUMP',
    ) as Phaser.GameObjects.Text | undefined;
    label?.setText('TAP = LOW  •  HOLD = HIGH');
    label?.setFontSize(23);
    label?.setPosition(360, 1190);
    label?.setDepth(54);
    label?.setBackgroundColor('rgba(36,48,74,0.58)');
    label?.setPadding(10, 5, 10, 5);
    return result;
  };
}
