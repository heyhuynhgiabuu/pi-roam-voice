import styles from "./voice.module.css";

export function MicGlyph() {
	return (
		<svg aria-hidden="true" className={styles.svgIcon} fill="none" viewBox="0 0 24 24">
			<path
				d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Zm5-3a1 1 0 1 0-2 0 3 3 0 0 1-6 0 1 1 0 1 0-2 0 5 5 0 0 0 4 4.9V19H9a1 1 0 1 0 0 2h6a1 1 0 1 0 0-2h-2v-3.1A5 5 0 0 0 17 11Z"
				fill="currentColor"
			/>
		</svg>
	);
}

export function MicOffGlyph() {
	return (
		<svg aria-hidden="true" className={styles.svgIcon} fill="none" viewBox="0 0 24 24">
			<path
				d="M15 11V6a3 3 0 0 0-5.4-1.8l5.3 5.3c.06.48.1.98.1 1.5ZM4.3 3.3a1 1 0 0 0-1.4 1.4l5.1 5.1V11a3 3 0 0 0 4.5 2.6l1.5 1.5A5 5 0 0 1 7 11a1 1 0 1 0-2 0 7 7 0 0 0 6 6.9V20H9a1 1 0 1 0 0 2h6a1 1 0 1 0 0-2h-2v-2.1a6.9 6.9 0 0 0 2.6-.9l3.7 3.7a1 1 0 0 0 1.4-1.4L4.3 3.3Z"
				fill="currentColor"
			/>
		</svg>
	);
}

export function VolumeGlyph() {
	return (
		<svg aria-hidden="true" className={styles.svgIcon} fill="none" viewBox="0 0 24 24">
			<path
				d="M11 5 6 9H3a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3l5 4V5Zm4.5 3.5a1 1 0 0 0-1.4 1.4 3 3 0 0 1 0 4.2 1 1 0 0 0 1.4 1.4 5 5 0 0 0 0-7Zm2.8-2.8a1 1 0 1 0-1.4 1.4 7 7 0 0 1 0 9.8 1 1 0 0 0 1.4 1.4 9 9 0 0 0 0-12.6Z"
				fill="currentColor"
			/>
		</svg>
	);
}

export function ChevronLeftGlyph() {
	return (
		<svg aria-hidden="true" className={styles.svgIcon} fill="none" viewBox="0 0 24 24">
			<path
				d="M14.7 6.7a1 1 0 0 1 0 1.4L10.8 12l3.9 3.9a1 1 0 1 1-1.4 1.4l-4.6-4.6a1 1 0 0 1 0-1.4l4.6-4.6a1 1 0 0 1 1.4 0Z"
				fill="currentColor"
			/>
		</svg>
	);
}

export function ChevronRightGlyph() {
	return (
		<svg aria-hidden="true" className={styles.svgIcon} fill="none" viewBox="0 0 24 24">
			<path
				d="M9.3 6.7a1 1 0 0 0 0 1.4L13.2 12l-3.9 3.9a1 1 0 1 0 1.4 1.4l4.6-4.6a1 1 0 0 0 0-1.4l-4.6-4.6a1 1 0 0 0-1.4 0Z"
				fill="currentColor"
			/>
		</svg>
	);
}

export function StopSquareGlyph() {
	return (
		<svg aria-hidden="true" className={styles.svgIcon} fill="none" viewBox="0 0 24 24">
			<rect fill="currentColor" height="10" rx="2" width="10" x="7" y="7" />
		</svg>
	);
}

export function PhoneOffGlyph() {
	return (
		<svg aria-hidden="true" className={styles.svgIcon} fill="none" viewBox="0 0 24 24">
			<path
				d="M12 9c-2.6 0-5 .6-7.2 1.7-.5.2-.8.7-.8 1.3v2.5c0 .8.8 1.3 1.5 1l2.8-1.1c.4-.2.7-.6.7-1.1v-1.2c1-.2 2-.3 3-.3s2 .1 3 .3v1.2c0 .5.3.9.7 1.1l2.8 1.1c.7.3 1.5-.2 1.5-1V12c0-.6-.3-1.1-.8-1.3C17 9.6 14.6 9 12 9Z"
				fill="currentColor"
			/>
		</svg>
	);
}
