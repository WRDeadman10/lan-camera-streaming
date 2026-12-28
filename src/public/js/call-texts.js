/**
 * @file call-texts.js
 * Every sentence of the video call that depends on a situation. Short words, no technical terms, buttons named by colour.
 */

/** The question that somebody has to answer with the green or the red button. */
export function describeRequest({ kind, fromName }, { facing }) {
  if (kind === 'unmute') {
    return {
      title: `${fromName} cannot hear you`,
      detail: 'Turn your sound on?',
      spoken: `${fromName} cannot hear you. To turn your sound on, press the green button. For no, press the red button.`
    };
  }
  const view = facing === 'environment' ? 'your face' : 'what is in front of you';
  return {
    title: `${fromName} wants to turn your camera`,
    detail: `${fromName} will then see ${view}.`,
    spoken: `${fromName} wants to turn your camera, to see ${view}. For okay, press the green button. For no, press the red button.`
  };
}

/** What the person who asked is told. */
export function describeResult({ kind, status }, name) {
  const isFlip = kind === 'flip-camera';
  const texts = {
    accepted: isFlip ? `${name} said OK. The camera is turning.` : `${name} said OK.`,
    done: isFlip ? `${name}'s camera is turned.` : `${name}'s sound is on.`,
    declined: `${name} said no.`,
    expired: `${name} did not answer. You can ask again.`,
    failed: isFlip ? `${name}'s camera could not be turned.` : `${name}'s sound could not be turned on.`
  };
  return texts[status] || '';
}

export function describeWaiting(kind, name) {
  return kind === 'flip-camera'
    ? `${name} is being asked. Tell ${name}: "Press the green button."`
    : `${name} is being asked to turn the sound on. Please wait.`;
}

/** Why camera and microphone did not start, with the thing to do about it. */
export function describeMediaError(err) {
  const name = err ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'The camera is not allowed yet. Press the green button again, then press "Allow". If nothing appears, open the settings of the browser and allow camera and microphone for this page.';
  }
  if (name === 'NotFoundError') {
    return 'No camera or microphone was found on this device.';
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return 'Another app is using the camera. Close the other app and press the green button again.';
  }
  return 'The camera did not start. Press the green button to try again.';
}
