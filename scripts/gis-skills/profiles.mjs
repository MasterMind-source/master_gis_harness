/** Model-visible Skill admissions for released Profiles and offline Profile overlays. */
const shared = ['geodata-intake', 'crs-and-measurements', 'map-delivery-qc', 'gis-task-planning', 'gis-job-recovery']
const raster = ['raster-nodata-masks', 'raster-fullscene-qc']

/** One reference list per GIS capability profile. */
export const profileSkills = Object.fromEntries(Object.entries({
  'gis-core': [...shared, 'vector-overlay-topology', 'spatiotemporal-analysis', 'scientific-claims-review'],
  'gis-terrain-hydro': [...shared, ...raster, 'watershed-exploration'],
  'gis-remote-sensing': [...shared, ...raster, 'forest-canopy-monitoring', 'specialized-rs-analysis', 'disaster-rs-assessment'],
  'gis-3d-survey': [...shared, 'scientific-claims-review', '3d-glb-delivery'],
}).map(([profile, names]) => [profile, names.map(name => `skill-${name}`)]))

/** Released Profile manifests. Remaining admissions are exercised through offline overlays. */
export const releasedProfiles = new Set(['gis-core', 'gis-terrain-hydro'])
