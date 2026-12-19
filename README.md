# BC-1 player

Play CDs from a teenage engineering EP/BC-1 through your computer, so you hear the disc and
your game in the same headphones.

**Open it: https://kolibrekrit.github.io/bc1-player/**

## Use it

1. Connect the BC-1's USB-C port to the computer, or to a KVM's USB port.
2. Open the page in Chrome or Edge and press Connect. Allow the microphone and MIDI devices:
   the BC-1 counts as both.
3. Put in a disc and press Play.

The disc plays through your normal output, mixed with everything else. The volume slider only
changes the disc. Leave the page open while you play; it can be in the background.

With a KVM, open the page on both computers. Whichever one has the BC-1 connects to it by itself.

Your keyboard's media keys control the disc too. The page shows the last one it received, so you
can check that they reach it while a game is in front.

## Good to know

- The BC-1 never reports what it is doing. The page can't show the track number or the disc's
  name, and "Playing" means that sound is arriving.
- The trace on the disc is the loudness of what you've heard. One turn is a minute, and it grows
  outwards like the data on a real CD.
- To learn device names, the browser briefly opens your default microphone the first time you
  connect. It is closed straight away.
- There is no server. The audio goes from the BC-1 to your speakers and is not recorded or sent.
- Safari can't run it, because it has no MIDI support.

## If something is wrong

| You see | Try |
| --- | --- |
| Waiting for the BC-1 | Use a regular USB port on the KVM. Ports meant for a keyboard and mouse often ignore other devices. |
| Microphone access is blocked | Allow the microphone in the site settings next to the address, then reload. |
| Another app is using the BC-1 | Close anything recording from it. On Windows, also turn off exclusive mode in its recording properties. |
| Buttons are off | Allow MIDI devices in the site settings, and close other music apps. |

## How it works

Plain HTML, CSS and JavaScript with no build step. The sound is a USB audio input opened with
echo cancellation, noise suppression and auto gain turned off. The buttons send MIDI control
changes on channel 1: 23 play, 24 stop, 25 next, 26 previous.

To run it locally, serve the folder and open the `localhost` address it prints:

    python3 -m http.server

Unofficial, and not made by teenage engineering. The font is
[Familjen Grotesk](https://github.com/Familjen-Sthlm/Familjen-Grotesk), under the
[SIL Open Font License](fonts/OFL.txt).
