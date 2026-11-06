/** Closed native Tool parameters; worker enforces conditional rule arguments. */
const type = { type: 'string', enum: ['string','integer','real','boolean','date'] } as const
const scalar = { oneOf: [{ type:'string' },{ type:'number' },{ type:'boolean' },{ type:'null' }] } as const
const path = { type: 'string', required: true, description: 'Session-relative .gpkg without traversal or symlinks; existing parent required.' } as const
const layer = { type: 'string', required: true, description: 'Exact layer name: ASCII letter then up to 62 letters, digits or underscores.' } as const
/** Omitted constraints are not checked. */
export const validationParameters = { input: path, layer, schema: { type:'object',required:true,additionalProperties:false,properties:{
  geometryType:{ type:'string',enum:['Point','MultiPoint','LineString','MultiLineString','Polygon','MultiPolygon'] },
  crs:{ type:'string',description:'Explicit EPSG code; missing source CRS is refused.' },
  requiredFields:{ type:'array',items:{ type:'object',additionalProperties:false,properties:{ name:{ type:'string',required:true },type:{ ...type,required:true },nullable:{ type:'boolean',description:'False checks every record for nulls; omission leaves nullability unconstrained.' } } } },
  valueRules:{ type:'array',items:{ type:'object',additionalProperties:false,properties:{ field:{ type:'string',required:true },kind:{ type:'string',enum:['not_null','range','allowed_values'],required:true },allowed:{ type:'array',items:scalar },min:{ type:'number' },max:{ type:'number' } } } },
} } } as const
/** Explicit ordered operations precede lossless type conversion. */
export const cleaningParameters = { input:path,layer,output:path,outputLayer:{ type:'string',description:'Defaults to cleaned; quarantine is reserved.' },
  fieldMap:{ type:'array',required:true,description:'Nonempty explicit mapping; no fields are implicitly copied.',items:{ type:'object',additionalProperties:false,properties:{ source:{ type:'string',required:true },target:{ type:'string',required:true },type:{ ...type,required:true },nullable:{ type:'boolean',required:true } } } },
  valueRules:{ type:'array',required:true,description:'Ordered target-field operations; [] means no normalization.',items:{ oneOf:[
    { type:'object',additionalProperties:false,properties:{ field:{ type:'string',required:true },operation:{ type:'string',const:'trim',required:true },trim:{ type:'boolean',const:true,required:true } } },
    { type:'object',additionalProperties:false,properties:{ field:{ type:'string',required:true },operation:{ type:'string',const:'change_case',required:true },caseMode:{ type:'string',enum:['lower','upper'],required:true } } },
    { type:'object',additionalProperties:false,properties:{ field:{ type:'string',required:true },operation:{ type:'string',const:'replace_value',required:true },from:{ ...scalar,required:true },to:{ ...scalar,required:true } } },
    { type:'object',additionalProperties:false,properties:{ field:{ type:'string',required:true },operation:{ type:'string',const:'map_null',required:true },nullTokens:{ type:'array',items:{ type:'string' },required:true } } },
  ] } },onInvalid:{ type:'string',enum:['fail','quarantine'],required:true,description:'fail publishes nothing on invalid values; quarantine preserves complete invalid records.' },
} as const
