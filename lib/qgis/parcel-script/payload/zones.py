"""Grow each parcel by a fixed setback plus a share of its equivalent radius."""
from math import pi, sqrt

from qgis.core import (
    QgsProcessingAlgorithm,
    QgsProcessingException,
    QgsProcessingParameterDistance,
    QgsProcessingParameterFeatureSink,
    QgsProcessingParameterFeatureSource,
    QgsWkbTypes,
)


class ParcelZones(QgsProcessingAlgorithm):
    def name(self):
        return "parcel_zones"

    def displayName(self):
        return "Parcel setback zones"

    def createInstance(self):
        return ParcelZones()

    def initAlgorithm(self, config=None):
        self.addParameter(QgsProcessingParameterFeatureSource("INPUT", "Parcels"))
        self.addParameter(QgsProcessingParameterDistance("DISTANCE", "Base setback", 10, "INPUT"))
        self.addParameter(QgsProcessingParameterFeatureSink("OUTPUT", "Zones"))

    def processAlgorithm(self, parameters, context, feedback):
        source = self.parameterAsSource(parameters, "INPUT", context)
        distance = self.parameterAsDouble(parameters, "DISTANCE", context)
        sink, destination = self.parameterAsSink(
            parameters, "OUTPUT", context, source.fields(), QgsWkbTypes.Polygon, source.sourceCrs()
        )
        for feature in source.getFeatures():
            if feedback.isCanceled():
                raise QgsProcessingException("Processing cancelled")
            geometry = feature.geometry()
            radius = sqrt(geometry.area() / pi)
            feature.setGeometry(geometry.buffer(distance + radius / 10, 12))
            if not sink.addFeature(feature):
                raise QgsProcessingException("Cannot write zone")
        sink.finalize()
        return {"OUTPUT": destination}
