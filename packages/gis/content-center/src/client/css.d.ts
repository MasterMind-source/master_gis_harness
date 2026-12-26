/** CSS Module imports in the browser face. */
declare module '*.module.css' {
  const classes: Readonly<Record<string, string>>
  export default classes
}
